/**
 * The SQL behind an order resolved by an operator, against a real Postgres (L32).
 * Not part of `npm test`: the unit glob is lib/test/*.test.ts.
 *
 * Run from apps/web, with Docker:
 *   node --experimental-strip-types --test lib/test/resolve-unknown.integration.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import postgres from 'postgres';

import { pauseUnknown, readAccount, release, saveHeld, screenReason } from '../checkout/operator-pool.ts';
import { claimStoreOrder, dropStoreOrder, keepSentStoreOrder, noteStoreOrder, sentStoreOrder, withResolveLease } from '../checkout/store-order-claim.ts';
import { checkoutStore, type CheckoutRecord } from '../checkout/store.ts';
import { resetDb } from '../db.ts';

const PORT = 55433;
const NAME = `chg-resolve-${process.pid}`;
const DB = `postgres://postgres:op@127.0.0.1:${PORT}/postgres`;
const ORDER = 'd7'.repeat(32);
const OTHER = 'e8'.repeat(32);

const docker = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

function record(over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return { orderId: ORDER, buyer: 'G', checkoutKind: 'coto_real_v1', retailer: 'coto', payment: 'unknown', ...over } as CheckoutRecord;
}

describe('resolve against Postgres', { concurrency: 1 }, () => {
  let sql: ReturnType<typeof postgres>;

  before(async () => {
    const started = docker(['run', '-d', '--rm', '--name', NAME, '-e', 'POSTGRES_PASSWORD=op', '-p', `${PORT}:5432`, 'postgres:16-alpine']);
    if (started.status !== 0) throw new Error(started.stderr);
    for (let attempt = 0; ; attempt++) {
      const logs = docker(['logs', NAME]);
      const ready = docker(['exec', NAME, 'pg_isready', '-U', 'postgres']).status === 0;
      if (ready && `${logs.stdout}${logs.stderr}`.includes('init process complete')) break;
      if (attempt > 60) throw new Error('postgres did not become ready');
      await delay(500);
    }
    sql = postgres(DB, { max: 4, prepare: false, fetch_types: false });
    for (const file of ['0006_kv.sql', '0015_operator_account.sql']) {
      await sql.unsafe(readFileSync(new URL(`../../../../supabase/migrations/${file}`, import.meta.url), 'utf8'));
    }
    process.env.DATABASE_URL = DB;
    resetDb(sql);
  });

  after(async () => {
    if (sql) await sql.end({ timeout: 5 });
    docker(['rm', '-f', NAME]);
  });

  beforeEach(async () => {
    await sql`delete from kv`;
    await sql`delete from operator_account`;
  });

  const seed = (status: string, reason: string | null, order: string | null = ORDER) => sql`
    insert into operator_account (id, chain, status, current_order, paused_reason, locked_at)
    values ('coto-1', 'coto', ${status}, ${order}, ${reason}, now())`;

  it('two releases free the account and count the charge once', async () => {
    await seed('paused', 'unknown_outcome');
    await Promise.all([release('coto-1', ORDER, 'placed', 50), release('coto-1', ORDER, 'placed', 50)]);
    const row = await readAccount('coto-1');
    assert.deepEqual([row?.status, row?.currentOrder, row?.pausedReason, row?.spentCentavos], ['free', null, null, 50]);
  });

  it('a busy row with no pause reason is released, and a screen keeps the account', async () => {
    await seed('busy', null);
    await release('coto-1', ORDER, 'not_attempted');
    assert.equal((await readAccount('coto-1'))?.status, 'free');
    await sql`delete from operator_account`;
    await seed('paused', screenReason('paused', 'unknown_outcome'));
    await release('coto-1', ORDER, 'not_attempted');
    const row = await readAccount('coto-1');
    assert.deepEqual([row?.status, row?.currentOrder, row?.pausedReason], ['paused', null, screenReason('free', null)]);
  });

  it('a write over a row that changed since it was read does nothing', async () => {
    await seed('paused', screenReason('free', null), null);
    const read = (await readAccount('coto-1'))!;
    assert.equal(await saveHeld(read, { ...read, status: 'free', pausedReason: null }), true);
    await sql`update operator_account set status = 'busy', current_order = ${OTHER}`;
    assert.equal(await saveHeld(read, { ...read, status: 'free', pausedReason: null }), false);
    assert.equal((await readAccount('coto-1'))?.currentOrder, OTHER);
  });

  it('a release that loses to the screen closing tries again', async () => {
    const screen = screenReason('paused', 'unknown_outcome');
    await seed('paused', screen);
    // Holds the row until the release has read it and is waiting to write.
    const closing = sql.begin(async (tx) => {
      await tx`update operator_account set paused_reason = 'unknown_outcome' where id = 'coto-1'`;
      await delay(150);
    });
    await delay(50);
    await Promise.all([closing, release('coto-1', ORDER, 'placed', 50)]);
    const row = await readAccount('coto-1');
    assert.deepEqual([row?.status, row?.currentOrder, row?.spentCentavos], ['free', null, 50]);
  });

  it('pauses only the account that order is using', async () => {
    await seed('busy', null, OTHER);
    await pauseUnknown('coto-1', ORDER);
    assert.equal((await readAccount('coto-1'))?.status, 'busy');
    await pauseUnknown('coto-1', OTHER);
    assert.equal((await readAccount('coto-1'))?.pausedReason, 'unknown_outcome');
  });

  it('a stale write keeps the resolved record, and a held one lives 30 days', async () => {
    const store = checkoutStore();
    const days = async () => Number((await sql`
      select round(extract(epoch from expires_at - now()) / 86400) as d from kv where key = ${`checkout:${ORDER}`}`)[0]?.d);
    await store.set(record({ resultCode: 'payment_unknown' }));
    assert.equal(await days(), 30);
    await store.set(record({ outcome: 'settled', payment: 'placed', storeOrderId: '87654321', operatorResolved: true }));
    assert.equal(await days(), 1);
    await store.set(record({ resultCode: 'payment_unknown' }));
    const rec = (await store.get(ORDER))!;
    assert.deepEqual(
      [rec.outcome, rec.payment, rec.storeOrderId, rec.operatorResolved, rec.resultCode ?? null],
      ['settled', 'placed', '87654321', true, null],
    );
  });

  it('one order number belongs to one order', async () => {
    const both = await Promise.all([claimStoreOrder('87654321', ORDER), claimStoreOrder('87654321', OTHER)]);
    assert.deepEqual(both.sort(), [false, true]);
    await sql`delete from kv`;
    assert.equal(await claimStoreOrder('87654321', ORDER), true);
    assert.equal(await claimStoreOrder('87654321', ORDER), true);
    await dropStoreOrder('87654321', OTHER);
    assert.equal(await claimStoreOrder('87654321', OTHER), false);
    await dropStoreOrder('87654321', ORDER);
    assert.equal(await claimStoreOrder('87654321', OTHER), true);
    await sql`delete from kv`;
    const other = record({ orderId: OTHER, payment: 'placed', outcome: 'settled', storeOrderId: '87654321' });
    await checkoutStore().set(other);
    assert.equal(await claimStoreOrder('87654321', ORDER), false);
    await noteStoreOrder(other);
    await sql`delete from kv where key like 'checkout:%'`;
    assert.equal(await claimStoreOrder('87654321', ORDER), false);
    await keepSentStoreOrder(ORDER, '87654321');
    assert.equal(await sentStoreOrder(ORDER), '87654321');
    assert.equal(JSON.stringify(await sql`select key from kv`).includes('87654321'), false);
  });

  it('the lease lets one press in, and the next one after it', async () => {
    const slow = withResolveLease(ORDER, async () => {
      await delay(100);
      return 'ran';
    });
    await delay(30);
    assert.equal(await withResolveLease(ORDER, async () => 'ran'), null);
    assert.equal(await slow, 'ran');
    assert.equal(await withResolveLease(ORDER, async () => 'ran'), 'ran');
  });
});
