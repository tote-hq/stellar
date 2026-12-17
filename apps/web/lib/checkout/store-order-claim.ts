/**
 * One Coto order number pays for one Changuito order, and one operator at a
 * time decides an order held as unknown.
 *
 * Both are claims in the `kv` table, or in process memory without a database.
 * The number is hashed into the key: it is never part of a log line or an
 * error, and a key is the part of a row that ends up in those.
 */
import { createHash, randomUUID } from 'node:crypto';

import { db, hasDatabase } from '../db.ts';
import { kvClaim, kvGet, kvRelease, kvSet } from '../kv.ts';
import { cotoRealRecord } from './coto-guard.ts';
import type { CheckoutRecord } from './store.ts';

const NUMBER_TTL_SECONDS = 60 * 60 * 24 * 400;
/** Longer than one close on the network, so a press that died lets the next one in. */
const LEASE_TTL_SECONDS = 180;

const numberKey = (number: string) => `store-order:coto:${createHash('sha256').update(number).digest('hex')}`;
/** The number an operator last sent for an order, until its close is known. */
const sentKey = (orderId: string) => `checkout-resolve-number:${orderId}`;
const leaseKey = (orderId: string) => `checkout-resolve:${orderId}`;

const g = globalThis as { __chgClaims?: Map<string, string>; __chgCheckouts?: Map<string, CheckoutRecord> };
const memory = () => (g.__chgClaims ??= new Map());

async function take(key: string, value: string, ttl: number): Promise<boolean> {
  if (hasDatabase()) return kvClaim(key, value, ttl);
  const held = memory().get(key);
  if (held !== undefined && held !== value) return false;
  memory().set(key, value);
  return true;
}

async function drop(key: string, value: string): Promise<void> {
  if (hasDatabase()) return kvRelease(key, value);
  if (memory().get(key) === value) memory().delete(key);
}

/** A live checkout record that already carries this number. Covers settles from before the claim existed. */
async function onAnotherRecord(number: string, orderId: string): Promise<boolean> {
  if (hasDatabase()) {
    const rows = await db()`
      select 1 as hit from kv
       where key like 'checkout:%' and key <> ${`checkout:${orderId}`} and expires_at > now()
         and value->>'checkoutKind' = 'coto_real_v1' and value->>'storeOrderId' = ${number}
       limit 1`;
    return Boolean(rows[0]);
  }
  return [...(g.__chgCheckouts?.values() ?? [])]
    .some((rec) => rec.orderId !== orderId && cotoRealRecord(rec) && rec.storeOrderId === number);
}

/** False when another order already has this number. */
export async function claimStoreOrder(number: string, orderId: string): Promise<boolean> {
  if (await onAnotherRecord(number, orderId)) return false;
  return take(numberKey(number), orderId, NUMBER_TTL_SECONDS);
}

/** Give a number back: the order closed without it. */
export async function dropStoreOrder(number: string, orderId: string): Promise<void> {
  await drop(numberKey(number), orderId);
}

/**
 * A settle can land after its answer is lost. The number sent with it stays
 * claimed, and is kept here so the next press can still record it.
 */
export async function sentStoreOrder(orderId: string): Promise<string | undefined> {
  const value = hasDatabase() ? await kvGet(sentKey(orderId)) : memory().get(sentKey(orderId));
  return typeof value === 'string' ? value : undefined;
}

export async function keepSentStoreOrder(orderId: string, number: string): Promise<void> {
  if (hasDatabase()) await kvSet(sentKey(orderId), number, NUMBER_TTL_SECONDS);
  else memory().set(sentKey(orderId), number);
}

/** Remember the number of a settled Coto order. Never throws: the money already moved. */
export async function noteStoreOrder(rec: CheckoutRecord): Promise<void> {
  const number = rec.storeOrderId?.trim();
  if (!number || rec.outcome !== 'settled' || !cotoRealRecord(rec)) return;
  try {
    await take(numberKey(number), rec.orderId, NUMBER_TTL_SECONDS);
  } catch (err) {
    console.error('[checkout/store-order]', err instanceof Error ? err.name : 'claim');
  }
}

/** Run `fn` alone for this order. Null when another press is already running. */
export async function withResolveLease<T>(orderId: string, fn: () => Promise<T>): Promise<T | null> {
  const token = randomUUID();
  if (!(await take(leaseKey(orderId), token, LEASE_TTL_SECONDS))) return null;
  try {
    return await fn();
  } finally {
    try {
      await drop(leaseKey(orderId), token);
    } catch (err) {
      console.error('[checkout/resolve] lease', err instanceof Error ? err.name : 'release');
    }
  }
}
