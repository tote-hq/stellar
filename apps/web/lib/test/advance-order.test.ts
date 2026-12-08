import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

import type { OrderAccount } from '../checkout/escrow-server.ts';
import type { CheckoutRecord } from '../checkout/store.ts';

/**
 * advanceOrder refunds a job the worker no longer has when Pay was never
 * pressed (HTTP 404), leaves the account locked when Pay was already pressed
 * (`payment: unknown`), and frees the account once the record has an outcome.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
delete env.DATABASE_URL;
env.SANDBOX_URL = 'https://sandbox.test';
env.SANDBOX_TOKEN = 'sandbox-test-token';

const ORDER = 'a1'.repeat(32);
const BASKET = 'b2'.repeat(32);
const BUYER = Keypair.random().publicKey();
const REFUND_TX = '22'.repeat(32);
const SETTLE_TX = '11'.repeat(32);

const escrow = {
  order: null as OrderAccount | null,
  refunds: [] as OrderAccount[],
  settles: [] as OrderAccount[],
};

/** `missing` is the worker's 404. `pressed` is the journal row after Pay. */
let jobRead: 'missing' | 'pressed' = 'missing';
const realFetch = globalThis.fetch;

mock.module(new URL('../checkout/escrow-server.ts', import.meta.url).href, {
  namedExports: {
    async readOrder() {
      return escrow.order;
    },
    async settleOrder(order: OrderAccount) {
      escrow.settles.push(order);
      return SETTLE_TX;
    },
    async refundOrder(order: OrderAccount) {
      escrow.refunds.push(order);
      return REFUND_TX;
    },
  },
});

function openOrder(over: Partial<OrderAccount> = {}): OrderAccount {
  const now = Math.floor(Date.now() / 1000);
  return {
    orderId: ORDER,
    buyer: BUYER,
    amount: 12_500_000n,
    basketHash: BASKET,
    status: 'open',
    openedAt: now - 60,
    deadline: now + 3_000,
    receiptHash: '00'.repeat(32),
    ...over,
  };
}

function record(over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return {
    orderId: ORDER,
    buyer: BUYER,
    amount: '12500000',
    amountCents: 1250,
    basketHash: BASKET,
    arsPerUsd: 1000,
    totalDisplay: '$12.50',
    retailer: 'dia',
    lines: [],
    handoffUrl: 'https://dia.test/cart',
    createdAt: Date.now(),
    jobId: 'job-1',
    openSig: 'ab'.repeat(32),
    startedAt: Date.now(),
    operatorAccountId: 'dia-1',
    fulfillmentMode: { mode: 'operator' },
    ...over,
  };
}

describe('advanceOrder', () => {
  let advanceOrder: (rec: CheckoutRecord) => Promise<Response>;
  let store: { get: (id: string) => Promise<CheckoutRecord | undefined>; set: (rec: CheckoutRecord) => Promise<void> };

  before(async () => {
    advanceOrder = (await import('../checkout/advance-order.ts')).advanceOrder;
    store = (await import('../checkout/store.ts')).checkoutStore();
  });

  beforeEach(async () => {
    escrow.order = openOrder();
    escrow.refunds = [];
    escrow.settles = [];
    jobRead = 'missing';
    const pool = await import('../checkout/operator-pool.ts');
    pool.__resetOperatorPoolForTests();
    (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.delete(ORDER);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.includes('/jobs/job-1')) return new Response('no', { status: 500 });
      if (jobRead === 'missing') return new Response('unknown job', { status: 404 });
      return new Response(JSON.stringify({
        job_id: 'job-1',
        status: 'failed',
        phase: 'payment',
        result: {
          reached_payment: true,
          payment: 'unknown',
          code: 'payment_unknown',
          items_added: 0,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  });

  after(() => {
    globalThis.fetch = realFetch;
    mock.reset();
  });

  async function seedBusy(): Promise<void> {
    const pool = await import('../checkout/operator-pool.ts');
    pool.__seedOperatorAccountForTests({
      id: 'dia-1',
      chain: 'dia',
      status: 'busy',
      currentOrder: ORDER,
      pausedReason: null,
      lockedAt: Date.now(),
      spentOn: null,
      spentCentavos: 0,
    });
  }

  it('refunds a record whose job read is a 404 (job lost) before payment', async () => {
    await seedBusy();
    const rec = record();
    await store.set(rec);

    const res = await advanceOrder(rec);
    assert.equal(res.status, 200);
    const body = await res.json() as { stage: string };
    assert.equal(body.stage, 'refunded');
    assert.equal(escrow.refunds.length, 1);
    assert.equal(escrow.settles.length, 0);
    const pool = await import('../checkout/operator-pool.ts');
    const row = await pool.readAccount('dia-1');
    assert.equal(row?.status, 'free');
    assert.equal(row?.currentOrder, null);
  });

  it('keeps a lost job after pay_pressed locked', async () => {
    jobRead = 'pressed';
    await seedBusy();
    const rec = record();
    await store.set(rec);

    const res = await advanceOrder(rec);
    assert.equal(res.status, 200);
    const body = await res.json() as { stage: string };
    assert.equal(body.stage, 'shopping');
    assert.equal(escrow.refunds.length, 0);
    assert.equal(escrow.settles.length, 0);
    const pool = await import('../checkout/operator-pool.ts');
    const row = await pool.readAccount('dia-1');
    assert.equal(row?.status, 'paused');
    assert.equal(row?.currentOrder, ORDER);
    assert.equal((await store.get(ORDER))?.outcome, undefined);
    assert.equal((await store.get(ORDER))?.payment, 'unknown');
  });

  it('releases the account when the record has an outcome', async () => {
    await seedBusy();
    const refunded = record({ outcome: 'refunded', payment: 'declined' });
    await store.set(refunded);

    const refundedRes = await advanceOrder(refunded);
    assert.equal((await refundedRes.json() as { stage: string }).stage, 'refunded');
    assert.equal(escrow.refunds.length, 0);
    const pool = await import('../checkout/operator-pool.ts');
    assert.equal((await pool.readAccount('dia-1'))?.status, 'free');
    assert.equal((await pool.readAccount('dia-1'))?.currentOrder, null);

    pool.__resetOperatorPoolForTests();
    await seedBusy();
    (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.delete(ORDER);
    const settled = record({ outcome: 'settled', payment: 'placed' });
    await store.set(settled);

    const settledRes = await advanceOrder(settled);
    assert.equal((await settledRes.json() as { stage: string }).stage, 'done');
    assert.equal(escrow.settles.length, 0);
    assert.equal((await pool.readAccount('dia-1'))?.status, 'free');
    assert.equal((await pool.readAccount('dia-1'))?.currentOrder, null);
  });
});
