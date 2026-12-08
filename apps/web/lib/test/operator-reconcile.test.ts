import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { CheckoutRecord } from '../checkout/store.ts';
import type { PoolAccount } from '../checkout/operator-pool.ts';
import {
  RECONCILE_CAP_MS,
  RECONCILE_EVERY_MS,
  __resetReconcileForTests,
  __setReconcileAdvanceForTests,
  reconcileBusy,
} from '../admin/operator-reconcile.ts';

/**
 * A console load frees a busy account whose order is already refunded,
 * advances each order at most once per 30s, and still returns the desk
 * when that advance is slow or throws. The log is the error name only.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
delete env.DATABASE_URL;
delete env.DIRECT_URL;

const ORDER_A = 'a1'.repeat(32);
const ORDER_B = 'b2'.repeat(32);
const BUYER = 'G'.repeat(56);

function account(over: Partial<PoolAccount> & Pick<PoolAccount, 'id' | 'status'>): PoolAccount {
  return {
    chain: over.id.startsWith('dia-') ? 'dia' : 'coto',
    currentOrder: null,
    pausedReason: null,
    lockedAt: null,
    spentOn: null,
    spentCentavos: 0,
    ...over,
  };
}

function record(over: Partial<CheckoutRecord> & Pick<CheckoutRecord, 'orderId'>): CheckoutRecord {
  return {
    buyer: BUYER,
    amount: '12500000',
    amountCents: 1250,
    basketHash: 'b2'.repeat(32),
    arsPerUsd: 1000,
    totalDisplay: '$12.50',
    retailer: 'dia',
    lines: [],
    handoffUrl: 'https://dia.test/cart',
    createdAt: 1_700_000_000_000,
    operatorAccountId: 'dia-1',
    fulfillmentMode: { mode: 'operator' },
    ...over,
  };
}

describe('reconcile busy accounts on console load', () => {
  let GET: (req: Request) => Promise<Response>;
  let adminCookie: string;
  let store: { get: (id: string) => Promise<CheckoutRecord | undefined>; set: (rec: CheckoutRecord) => Promise<void> };

  before(async () => {
    const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-reconcile' },
      'test-only-admin-secret',
    );
    assert.ok(token);
    adminCookie = `${ADMIN_COOKIE}=${token}`;
    __setAdminStoreForTests({
      async sessionByHash() {
        return { adminId: 'op' };
      },
      async notifyOnce() {
        return undefined;
      },
    } as never);
    store = (await import('../checkout/store.ts')).checkoutStore();
    GET = (await import('../../app/api/admin/challenges/route.ts')).GET;
  });

  beforeEach(async () => {
    const { __resetOperatorPoolForTests } = await import('../checkout/operator-pool.ts');
    __resetReconcileForTests();
    __resetOperatorPoolForTests();
    (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.clear();
  });

  after(async () => {
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const { __resetOperatorPoolForTests } = await import('../checkout/operator-pool.ts');
    __setAdminStoreForTests(null);
    __resetReconcileForTests();
    __resetOperatorPoolForTests();
  });

  function authed(path: string): Request {
    return new Request(`https://admin.changuito.me${path}`, {
      headers: { cookie: adminCookie },
    });
  }

  async function seedBusy(id: string, orderId: string, lockedAt: number, rec: CheckoutRecord): Promise<void> {
    const { __seedOperatorAccountForTests } = await import('../checkout/operator-pool.ts');
    __seedOperatorAccountForTests(account({
      id,
      status: 'busy',
      currentOrder: orderId,
      lockedAt,
    }));
    await store.set(rec);
  }

  it('frees a busy account whose order is refunded after one reconcileBusy', async () => {
    const now = Date.now();
    await seedBusy('dia-1', ORDER_A, now, record({
      orderId: ORDER_A,
      outcome: 'refunded',
      payment: 'declined',
      jobId: 'job-1',
    }));

    await reconcileBusy(now);

    const { readAccount } = await import('../checkout/operator-pool.ts');
    const row = await readAccount('dia-1');
    assert.equal(row?.status, 'free');
    assert.equal(row?.currentOrder, null);
  });

  it('advances each order at most once per 30 s', async () => {
    assert.equal(RECONCILE_EVERY_MS, 30_000);
    const calls: string[] = [];
    __setReconcileAdvanceForTests(async (rec) => {
      calls.push(rec.orderId);
      return new Response(null, { status: 200 });
    });
    const t = 1_700_000_000_000;
    await seedBusy('coto-1', ORDER_A, t, record({ orderId: ORDER_A, operatorAccountId: 'coto-1', retailer: 'coto' }));
    await reconcileBusy(t);
    await seedBusy('coto-2', ORDER_B, t, record({ orderId: ORDER_B, operatorAccountId: 'coto-2', retailer: 'coto' }));
    await reconcileBusy(t + RECONCILE_EVERY_MS - 1);
    assert.deepEqual(calls, [ORDER_A, ORDER_B]);
    await reconcileBusy(t + RECONCILE_EVERY_MS);
    assert.deepEqual(calls, [ORDER_A, ORDER_B, ORDER_A]);
  });

  it('logs a thrown advanceOrder by error name only and still returns the desk', async () => {
    const secret = 'buyer postal 1425 wallet note';
    const boom = new Error(secret);
    boom.name = 'AdvanceBoom';
    __setReconcileAdvanceForTests(async () => {
      throw boom;
    });
    const now = Date.now();
    await seedBusy('coto-1', ORDER_A, now, record({
      orderId: ORDER_A,
      operatorAccountId: 'coto-1',
      retailer: 'coto',
    }));
    const logs: string[] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '));
    };
    try {
      const res = await GET(authed('/api/admin/challenges'));
      assert.equal(res.status, 200);
      const body = await res.json() as { accounts: { id: string; status: string }[] };
      assert.equal(body.accounts.find((row) => row.id === 'coto-1')?.status, 'busy');
      const text = logs.join('\n');
      assert.match(text, /AdvanceBoom/);
      assert.equal(text.includes(secret), false);
    } finally {
      console.error = previous;
    }
  });

  it('the 5 s cap does not fail the response', async () => {
    assert.equal(RECONCILE_CAP_MS, 5_000);
    __setReconcileAdvanceForTests(() => new Promise(() => {}));
    const now = Date.now();
    await seedBusy('coto-1', ORDER_A, now, record({
      orderId: ORDER_A,
      operatorAccountId: 'coto-1',
      retailer: 'coto',
    }));
    const started = Date.now();
    const res = await GET(authed('/api/admin/challenges'));
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    assert.ok(elapsed >= RECONCILE_CAP_MS - 250, `response took ${elapsed}ms`);
    assert.ok(elapsed < RECONCILE_CAP_MS + 3_000, `response took ${elapsed}ms`);
    const body = await res.json() as { accounts: { id: string; status: string }[]; challenges: unknown[] };
    assert.equal(body.accounts.find((row) => row.id === 'coto-1')?.status, 'busy');
    assert.ok(Array.isArray(body.challenges));
  });
});
