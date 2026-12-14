import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

import type { CheckoutRecord } from '../checkout/store.ts';

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.CHG_SESSION_SECRET = 'session-test-secret';
env.SANDBOX_URL = 'https://sandbox.lifecycle.test';
env.SANDBOX_TOKEN = 'tok';
delete env.DATABASE_URL;

const BUYER = Keypair.random().publicKey();
const REPLAY = '0193b2a0-7c1e-7a3b-9f00-1234567890ab';
const escrow = { status: 'open' as 'open' | 'settled' | 'refunded', refundThrows: false, refunds: 0 };
let job: Record<string, unknown> = {};

mock.module(new URL('../checkout/escrow-server.ts', import.meta.url).href, {
  namedExports: {
    async readOrder(orderId: string) {
      const now = Math.floor(Date.now() / 1000);
      return {
        orderId, buyer: BUYER, amount: 10_000_000n, basketHash: 'ab'.repeat(32),
        status: escrow.status, openedAt: now - 30, deadline: now + 3600, receiptHash: '00'.repeat(32),
      };
    },
    async settleOrder() {
      escrow.status = 'settled';
      return '11'.repeat(32);
    },
    async refundOrder() {
      if (escrow.refundThrows) throw new Error('fetch failed at https://rpc.secret.example/?key=SENTINEL');
      escrow.refunds += 1;
      escrow.status = 'refunded';
      return '22'.repeat(32);
    },
    async ordersOf() {
      return [];
    },
  },
});

function record(orderId: string, over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return {
    orderId,
    buyer: BUYER,
    amount: '10000000',
    amountCents: 1000,
    basketHash: 'ab'.repeat(32),
    arsPerUsd: 1000,
    totalDisplay: '$10.00',
    retailer: 'coto',
    lines: [
      { name: 'Leche', skuId: 'sku-1', quantity: 2, lineTotal: '200000' },
      { name: 'Pan', skuId: 'sku-2', quantity: 1, lineTotal: '47400' },
    ],
    handoffUrl: null,
    createdAt: Date.now(),
    jobId: 'job-life',
    openSig: 'cd'.repeat(32),
    checkoutKind: 'coto_real_v1',
    mode: 'live',
    startedAt: Date.now(),
    fulfillmentMode: { mode: 'operator' },
    ...over,
  } as CheckoutRecord;
}

describe('lifecycle events (#278)', () => {
  let GET: (req: Request) => Promise<Response>;
  let cookie: string;
  let store: { get: (id: string) => Promise<CheckoutRecord | null>; set: (rec: CheckoutRecord) => Promise<void> };

  before(async () => {
    const { mintUserToken, USER_COOKIE } = await import('../login-gate.ts');
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests(() => {});
    cookie = `${USER_COOKIE}=${encodeURIComponent(await mintUserToken(BUYER, 'session-test-secret'))}`;
    store = (await import('../checkout/store.ts')).checkoutStore() as never;
    GET = (await import('../../app/api/checkout/status/route.ts')).GET;
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (/\/jobs\/[^/?]+$/.test(url)) return Response.json(job);
      return new Response('{}', { status: 500 });
    });
  });

  beforeEach(async () => {
    const { __resetOrderEventsForTests, __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    __resetOrderEventsForTests();
    __setOrderEventSqlForTests(null);
    escrow.status = 'open';
    escrow.refundThrows = false;
    escrow.refunds = 0;
    job = { job_id: 'job-life', status: 'running', phase: 'shop', events: [] };
  });

  after(async () => {
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests(null);
    mock.reset();
  });

  const poll = (orderId: string) =>
    GET(new Request(`https://app.changuito.me/api/checkout/status?orderId=${orderId}`, { headers: { cookie } }));

  async function kinds(orderId: string): Promise<string[]> {
    const { listOrderEvents } = await import('../obs/order-events.ts');
    return (await listOrderEvents(orderId)).map((row) => row.kind);
  }

  it('quote records quote and basket_locked', async () => {
    const { noteQuote } = await import('../obs/lifecycle.ts');
    const { listOrderEvents } = await import('../obs/order-events.ts');
    const orderId = 'a1'.repeat(32);
    await store.set(record(orderId));
    await noteQuote(new Request('https://app.changuito.me/api/checkout/quote'), Response.json({ orderId }));
    const rows = await listOrderEvents(orderId);
    assert.deepEqual(rows.map((row) => row.kind), ['quote', 'basket_locked', 'basket_line', 'basket_line']);
    assert.equal(rows[0]!.detail.chain, 'coto');
    assert.equal(rows[0]!.detail.centavos, 247400);
    assert.equal(rows[1]!.detail.count, 2);
    assert.deepEqual(rows[2]!.detail, { line: 'Leche', sku: 'sku-1', quantity: 2 });
  });

  it('a valid x-chg-replay records replay_linked once per order', async () => {
    const { noteQuote, noteReplay } = await import('../obs/lifecycle.ts');
    const orderId = 'a2'.repeat(32);
    await store.set(record(orderId));
    const req = new Request('https://app.changuito.me/api/checkout/quote', { headers: { 'x-chg-replay': REPLAY } });
    await noteQuote(req, Response.json({ orderId }));
    await noteReplay(req, orderId);
    assert.equal((await kinds(orderId)).filter((kind) => kind === 'replay_linked').length, 1);
  });

  it('an invalid x-chg-replay records nothing', async () => {
    const { noteReplay } = await import('../obs/lifecycle.ts');
    const orderId = 'a3'.repeat(32);
    for (const bad of ['not-a-session', REPLAY + 'x', 'javascript:alert(1)']) {
      await noteReplay(new Request('https://x.test', { headers: { 'x-chg-replay': bad } }), orderId);
    }
    assert.deepEqual(await kinds(orderId), []);
  });

  it('start records job_started with account', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const { listOrderEvents } = await import('../obs/order-events.ts');
    const orderId = 'a4'.repeat(32);
    __setCotoRealStartForTests({
      readOrder: async () => ({ buyer: BUYER, status: 'open', amount: 10_000_000n, basketHash: 'ab'.repeat(32) }),
      catalog: async () => null,
      starter: async () => 'job-started-1',
    });
    try {
      const rec = record(orderId, { jobId: undefined, fulfillmentMode: undefined, fulfillment: 'pickup', city: 'CABA' });
      await startCotoRealCheckout(rec, 'sig');
      const rows = await listOrderEvents(orderId);
      assert.deepEqual(rows.map((row) => row.kind), ['open_confirmed', 'job_started']);
      assert.equal(rows[1]!.detail.jobId, 'job-started-1');
      assert.equal('account' in rows[1]!.detail, true);
    } finally {
      __setCotoRealStartForTests(null);
    }
  });

  it('advanceOrder ingests job events on each read', async () => {
    const orderId = 'a5'.repeat(32);
    await store.set(record(orderId));
    job.events = [{ seq: 1, at: 1000, kind: 'phase', phase: 'shop' }];
    await poll(orderId);
    job.events = [{ seq: 1, at: 1000, kind: 'phase', phase: 'shop' }, { seq: 2, at: 2000, kind: 'phase', phase: 'caja' }];
    await poll(orderId);
    await poll(orderId);
    assert.deepEqual(await kinds(orderId), ['phase', 'phase']);
  });

  it('a settle failure records close_attempt with a code, not a message', async () => {
    const { listOrderEvents } = await import('../obs/order-events.ts');
    const errors = console.error;
    console.error = () => {};
    try {
      const orderId = 'a6'.repeat(32);
      await store.set(record(orderId));
      job = { job_id: 'job-life', status: 'failed', phase: 'shop', result: { payment: 'not_attempted', code: 'store_closed' }, events: [] };
      escrow.refundThrows = true;
      await poll(orderId);
      const rows = await listOrderEvents(orderId);
      const attempt = rows.find((row) => row.kind === 'close_attempt');
      assert.ok(attempt);
      assert.equal(attempt.detail.reason, 'rpc_unavailable');
      assert.equal(attempt.detail.outcome, 'refund');
      assert.equal(attempt.detail.count, 1);
      assert.equal(JSON.stringify(rows).includes('SENTINEL'), false);
      assert.equal(rows.filter((row) => row.kind === 'job_end').length, 1);
    } finally {
      console.error = errors;
    }
  });

  it('a closed order records closed once', async () => {
    const orderId = 'a7'.repeat(32);
    await store.set(record(orderId));
    job = { job_id: 'job-life', status: 'failed', phase: 'shop', result: { payment: 'not_attempted' }, events: [] };
    await poll(orderId);
    await poll(orderId);
    await poll(orderId);
    const all = await kinds(orderId);
    assert.equal(all.filter((kind) => kind === 'closed').length, 1);
    assert.equal(all.filter((kind) => kind === 'job_end').length, 1);
    assert.equal(escrow.refunds, 1);
  });

  it('an event write that throws does not change the status response', async () => {
    const { __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    const first = 'a8'.repeat(32);
    const second = 'a9'.repeat(32);
    job = { job_id: 'job-life', status: 'running', phase: 'shop', events: [{ seq: 1, at: 1, kind: 'phase', phase: 'shop' }] };
    await store.set(record(first));
    const normal = await (await poll(first)).json();
    __setOrderEventSqlForTests(async () => {
      throw new Error('db down');
    });
    await store.set(record(second));
    const broken = await (await poll(second)).json();
    delete normal.orderId;
    delete broken.orderId;
    assert.deepEqual(broken, normal);
  });
});
