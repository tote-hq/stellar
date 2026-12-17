import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

import type { OrderAccount } from '../checkout/escrow-server.ts';
import type { CheckoutRecord } from '../checkout/store.ts';
import type { PoolAccount } from '../checkout/operator-pool.ts';

/**
 * An operator closes a Coto order held as unknown (tote-hq/changuito-tasks#287).
 * This moves money: every refusal below also checks that nothing moved.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
env.SANDBOX_URL = 'https://sandbox.test';
env.SANDBOX_TOKEN = 'sandbox-test-token';
delete env.DATABASE_URL;

const ORDER = 'd7'.repeat(32);
const OTHER = 'e8'.repeat(32);
const BUYER = Keypair.random().publicKey();
const NUMBER = '87654321';

const chain = {
  order: null as OrderAccount | null,
  settles: 0,
  refunds: 0,
  /** Runs instead of the next close. */
  instead: null as (() => void) | null,
  /** A close waits for this, so two presses overlap. */
  gate: Promise.resolve() as Promise<void>,
};

async function close(kind: 'settled' | 'refunded'): Promise<string> {
  await chain.gate;
  if (chain.instead) {
    const run = chain.instead;
    chain.instead = null;
    run();
  }
  // The contract refuses a second close.
  if (chain.order?.status !== 'open') throw new Error('Error(Contract, #5)');
  chain.order = { ...chain.order, status: kind };
  if (kind === 'settled') chain.settles += 1;
  else chain.refunds += 1;
  return '11'.repeat(32);
}

mock.module(new URL('../checkout/escrow-server.ts', import.meta.url).href, {
  namedExports: {
    async readOrder() {
      return chain.order && { ...chain.order };
    },
    settleOrder: () => close('settled'),
    refundOrder: () => close('refunded'),
  },
});

const realFetch = globalThis.fetch;
const lines: string[] = [];
const realConsole = { log: console.log, error: console.error, warn: console.warn };

function openOrder(over: Partial<OrderAccount> = {}): OrderAccount {
  const now = Math.floor(Date.now() / 1000);
  return {
    orderId: ORDER, buyer: BUYER, amount: 12_500_000n, basketHash: 'b2'.repeat(32), status: 'open',
    openedAt: now - 60, deadline: now + 3_000, receiptHash: '00'.repeat(32), ...over,
  };
}

function record(over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return {
    orderId: ORDER, buyer: BUYER, amount: '12500000', amountCents: 1250, basketHash: 'b2'.repeat(32),
    arsPerUsd: 1000, totalDisplay: '$12.50', retailer: 'coto', lines: [], handoffUrl: null,
    createdAt: Date.now(), checkoutKind: 'coto_real_v1', mode: 'live', jobId: 'job-1',
    openSig: 'ab'.repeat(32), startedAt: Date.now(), operatorAccountId: 'coto-1',
    fulfillmentMode: { mode: 'operator' }, payment: 'unknown', resultCode: 'payment_unknown',
    unknownAlerted: true, obsJobEnd: true, lockCentavos: 900_000, ...over,
  };
}

describe('resolve an order held as unknown', { concurrency: 1 }, () => {
  let pool: typeof import('../checkout/operator-pool.ts');
  let store: ReturnType<typeof import('../checkout/store.ts').checkoutStore>;
  let events: typeof import('../obs/order-events.ts');
  let advanceOrder: typeof import('../checkout/advance-order.ts').advanceOrder;
  let route: typeof import('../../app/api/admin/orders/[id]/resolve/route.ts');
  let cookie = '';
  let stamp = '';

  before(async () => {
    pool = await import('../checkout/operator-pool.ts');
    store = (await import('../checkout/store.ts')).checkoutStore();
    events = await import('../obs/order-events.ts');
    ({ advanceOrder } = await import('../checkout/advance-order.ts'));
    route = await import('../../app/api/admin/orders/[id]/resolve/route.ts');
    const { signAdminCookie, tokenHash, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests({ async sessionByHash() { return { adminId: 'op' }; } } as never);
    cookie = `${ADMIN_COOKIE}=${await signAdminCookie({ exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-resolve' }, 'test-only-admin-secret')}`;
    stamp = (await tokenHash('jti-resolve')).slice(0, 12);
  });

  function seed(over: Partial<PoolAccount> = {}): void {
    pool.__seedOperatorAccountForTests({
      id: 'coto-1', chain: 'coto', status: 'paused', currentOrder: ORDER, pausedReason: 'unknown_outcome',
      lockedAt: Date.now(), spentOn: null, spentCentavos: 0, ...over,
    });
  }

  beforeEach(async () => {
    const g = globalThis as { __chgCheckouts?: Map<string, CheckoutRecord>; __chgClaims?: Map<string, string> };
    g.__chgCheckouts?.clear();
    g.__chgClaims?.clear();
    chain.order = openOrder();
    chain.settles = 0;
    chain.refunds = 0;
    chain.instead = null;
    chain.gate = Promise.resolve();
    pool.__resetOperatorPoolForTests();
    events.__resetOrderEventsForTests();
    seed();
    await store.set(record());
    lines.length = 0;
    for (const key of ['log', 'error', 'warn'] as const) console[key] = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    globalThis.fetch = (async () => Response.json({
      job_id: 'job-1', status: 'failed', phase: 'payment',
      result: { reached_payment: true, payment: 'unknown', code: 'payment_unknown', items_added: 0 },
    })) as typeof fetch;
  });

  after(() => {
    Object.assign(console, realConsole);
    globalThis.fetch = realFetch;
    mock.reset();
  });

  const press = async (body: unknown, opts: { id?: string; headers?: Record<string, string> } = {}) => {
    const id = opts.id ?? ORDER;
    const res = await route.POST(
      new Request(`https://admin.changuito.me/api/admin/orders/${id}/resolve`, {
        method: 'POST',
        headers: opts.headers ?? { cookie, 'x-csrf-token': 'csrf-test' },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id }) },
    );
    return { status: res.status, result: res.status === 401 ? null : (await res.json() as { result: string }).result };
  };
  const placed = { outcome: 'placed', orderNumber: NUMBER };
  const notPlaced = { outcome: 'not_placed' };
  const account = async () => (await pool.readAccount('coto-1'))!;
  const decisions = async () => (await events.listOrderEvents(ORDER)).filter((row) => row.kind === 'operator_resolve');
  const untouched = async () => {
    assert.deepEqual([chain.settles, chain.refunds], [0, 0]);
    assert.equal((await account()).status, 'paused');
    assert.equal((await account()).currentOrder, ORDER);
  };

  it('RU-06 a purchase that exists settles once, keeps the number and frees the account', async () => {
    assert.deepEqual(await press({ outcome: 'placed', orderNumber: '87.654.321' }), { status: 200, result: 'settled' });
    assert.deepEqual([chain.settles, chain.refunds], [1, 0]);
    const rec = (await store.get(ORDER))!;
    assert.deepEqual([rec.outcome, rec.payment, rec.storeOrderId], ['settled', 'placed', NUMBER]);
    const row = await account();
    assert.deepEqual([row.status, row.currentOrder, row.pausedReason], ['free', null, null]);
    assert.equal(row.spentCentavos, 900_000);
  });

  it('RU-07 no purchase refunds once and frees the account', async () => {
    assert.equal((await press(notPlaced)).result, 'refunded');
    assert.deepEqual([chain.settles, chain.refunds], [0, 1]);
    const rec = (await store.get(ORDER))!;
    assert.deepEqual([rec.outcome, rec.payment], ['refunded', 'not_attempted']);
    assert.equal((await account()).status, 'free');
    assert.equal((await account()).spentCentavos, 0);
  });

  it('RU-08 refuses an order that is not held', async () => {
    const wrong: Partial<CheckoutRecord>[] = [
      { payment: undefined },
      { payment: 'placed', outcome: 'settled' },
      { payment: 'declined', outcome: 'refunded' },
      { checkoutKind: undefined, retailer: 'dia' },
    ];
    for (const over of wrong) {
      (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.clear();
      await store.set(record(over));
      for (const body of [placed, notPlaced, { outcome: 'closed' }]) assert.equal((await press(body)).result, 'rejected');
    }
    assert.equal((await press(placed, { id: OTHER })).result, 'rejected');
    await untouched();
  });

  it('RU-09 needs the session, the CSRF token and a valid body', async () => {
    assert.equal((await press(placed, { headers: {} })).status, 401);
    assert.equal((await press(placed, { headers: { cookie } })).status, 401);
    assert.equal((await press(placed, { headers: { cookie, 'x-csrf-token': 'other' } })).status, 401);
    for (const body of [null, {}, { outcome: 'placed' }, { outcome: 'placed', orderNumber: '12a' }, { outcome: 'refund' }]) {
      assert.equal((await press(body)).status, 400);
    }
    assert.equal((await press(placed, { id: 'nope' })).status, 400);
    const read = await route.GET(new Request('https://admin.changuito.me/x'), { params: Promise.resolve({ id: ORDER }) });
    assert.equal(read.status, 401);
    await untouched();
  });

  it('RU-10 a double press closes once and leaves one event', async () => {
    let open = () => {};
    chain.gate = new Promise((resolve) => { open = resolve; });
    const first = press(placed);
    const second = press(placed);
    setTimeout(open, 20);
    assert.deepEqual([(await first).result, (await second).result].sort(), ['busy', 'settled']);
    assert.equal((await press(placed)).result, 'settled');
    assert.equal((await press(notPlaced)).result, 'settled');
    assert.deepEqual([chain.settles, chain.refunds], [1, 0]);
    assert.equal((await decisions()).length, 1);
    assert.equal((await account()).spentCentavos, 900_000);
  });

  it('RU-10 a press that died before the release is finished by the next one', async () => {
    await press(placed);
    seed();
    assert.equal((await press(placed)).result, 'settled');
    assert.equal((await account()).status, 'free');
    assert.equal(chain.settles, 1);
  });

  it('RU-11 two opposite decisions close once, and the record is what the chain did', async () => {
    let open = () => {};
    chain.gate = new Promise((resolve) => { open = resolve; });
    setTimeout(open, 20);
    const results = await Promise.all([press(placed), press(notPlaced)]);
    assert.equal(results.filter((row) => row.result === 'busy').length, 1);
    assert.equal(chain.settles + chain.refunds, 1);
    assert.equal((await store.get(ORDER))?.outcome, chain.order?.status);

  });

  it('RU-11 a buyer refund that lands first wins over a settle', async () => {
    chain.instead = () => { chain.order = openOrder({ status: 'refunded' }); };
    assert.equal((await press(placed)).result, 'refunded');
    const rec = (await store.get(ORDER))!;
    assert.deepEqual([rec.outcome, rec.payment, rec.storeOrderId], ['refunded', 'not_attempted', undefined]);
    assert.equal(chain.settles, 0);
    assert.equal((await account()).status, 'free');
    assert.equal((await account()).spentCentavos, 900_000);
  });

  it('RU-12 an escrow that already closed moves nothing and frees the account', async () => {
    const read = () => route.GET(
      new Request('https://admin.changuito.me/x', { headers: { cookie } }), { params: Promise.resolve({ id: ORDER }) },
    ).then((res) => res.json());
    assert.deepEqual(await read(), { escrow: 'open' });
    assert.equal((await press({ outcome: 'closed' })).result, 'rejected');
    await untouched();
    for (const status of ['refunded', 'settled'] as const) {
      (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.clear();
      await store.set(record());
      seed();
      chain.order = openOrder({ status });
      assert.deepEqual(await read(), { escrow: status });
      assert.equal((await press({ outcome: 'closed' })).result, status);
      assert.deepEqual([chain.settles, chain.refunds], [0, 0]);
      assert.equal((await store.get(ORDER))?.outcome, status);
      assert.equal((await account()).status, 'free');
      assert.deepEqual(await read(), { escrow: null });
    }
  });

  it('RU-13 a number that belongs to another order is refused', async () => {
    const other = record({ orderId: OTHER, payment: 'placed', outcome: 'settled', storeOrderId: NUMBER });
    await store.set(other);
    assert.equal((await press(placed)).result, 'used');
    await untouched();
    assert.equal((await store.get(ORDER))?.payment, 'unknown');
    assert.equal((await decisions()).length, 0);

    // The other record expired, but its number was kept when it settled.
    const { noteStoreOrder } = await import('../checkout/store-order-claim.ts');
    await noteStoreOrder(other);
    (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.delete(OTHER);
    assert.equal((await press(placed)).result, 'used');
    await untouched();
    assert.equal((await press({ outcome: 'placed', orderNumber: '11112222' })).result, 'settled');
  });

  it('RU-14 a close that fails keeps the order held, and a corrected number works', async () => {
    chain.instead = () => { throw new Error('fetch failed'); };
    assert.equal((await press(placed)).result, 'failed');
    await untouched();
    const rec = (await store.get(ORDER))!;
    assert.deepEqual([rec.outcome, rec.payment, rec.storeOrderId], [undefined, 'unknown', undefined]);
    const { claimStoreOrder } = await import('../checkout/store-order-claim.ts');
    assert.equal(await claimStoreOrder(NUMBER, OTHER), false);
    assert.equal((await press({ outcome: 'placed', orderNumber: '11112222' })).result, 'settled');
    assert.equal((await store.get(ORDER))?.storeOrderId, '11112222');
    assert.equal(await claimStoreOrder(NUMBER, OTHER), true);
  });

  it('RU-14 a settle that lands after its answer is lost keeps its number', async () => {
    chain.instead = () => { throw new Error('fetch failed'); };
    assert.equal((await press(placed)).result, 'failed');
    chain.order = openOrder({ status: 'settled' });
    assert.equal((await press({ outcome: 'closed' })).result, 'settled');
    assert.equal((await store.get(ORDER))?.storeOrderId, NUMBER);
    const { claimStoreOrder } = await import('../checkout/store-order-claim.ts');
    assert.equal(await claimStoreOrder(NUMBER, OTHER), false);
  });

  it('RU-15 a poll that releases the account first still counts the charge', async () => {
    await press(placed);
    seed();
    await advanceOrder(structuredClone((await store.get(ORDER))!));
    assert.deepEqual([(await account()).status, (await account()).spentCentavos], ['free', 900_000]);
  });

  it('RU-15 a held order is not refunded when the worker forgets the job', async () => {
    globalThis.fetch = (async () => new Response('unknown job', { status: 404 })) as typeof fetch;
    await advanceOrder(structuredClone((await store.get(ORDER))!));
    await untouched();
    assert.equal((await store.get(ORDER))?.payment, 'unknown');
  });

  it('RU-15 a poll that read the order before the decision changes nothing after it', async () => {
    const stale = structuredClone((await store.get(ORDER))!);
    await press(placed);
    seed({ status: 'busy', currentOrder: OTHER, pausedReason: null });
    await advanceOrder(stale);
    const rec = (await store.get(ORDER))!;
    assert.deepEqual([rec.outcome, rec.payment, rec.storeOrderId], ['settled', 'placed', NUMBER]);
    assert.deepEqual([(await account()).status, (await account()).currentOrder], ['busy', OTHER]);
    assert.deepEqual([chain.settles, chain.refunds], [1, 0]);
  });

  it('RU-16 the event names the admin, and the number is in no event and no log line', async () => {
    chain.instead = () => { throw new Error('fetch failed'); };
    await press(placed);
    await press(placed);
    const all = await events.listOrderEvents(ORDER);
    assert.deepEqual((await decisions()).map((row) => row.detail), [{ admin: stamp, outcome: 'placed' }, { admin: stamp, outcome: 'placed' }]);
    assert.equal(JSON.stringify(all).includes(NUMBER), false);
    assert.ok(lines.length > 0);
    assert.equal(lines.join('\n').includes(NUMBER), false);
  });

  it('RU-17 the shopper sees the usual confirmation or refund', async () => {
    await press(placed);
    const done = await (await advanceOrder((await store.get(ORDER))!)).json() as Record<string, unknown>;
    assert.deepEqual([done.stage, done.storeOrderId, done.error, done.code], ['done', NUMBER, null, undefined]);

    (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.clear();
    await store.set(record());
    chain.order = openOrder();
    seed();
    await press(notPlaced);
    const back = await (await advanceOrder((await store.get(ORDER))!)).json() as Record<string, unknown>;
    assert.deepEqual([back.stage, back.error, back.code], ['refunded', 'No pudimos completar el pedido. Te devolvemos el saldo.', undefined]);
    assert.equal(/manual|operatorResolved|unknown/i.test(JSON.stringify([done, back])), false);
  });
});
