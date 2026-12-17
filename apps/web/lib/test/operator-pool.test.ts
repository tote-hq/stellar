import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, beforeEach, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

delete process.env.DATABASE_URL;
delete process.env.SANDBOX_URL;
process.env.ARS_PER_USD = '1000';

mock.module('@changuito/mcp/compare', {
  namedExports: {
    cotoPricer() {
      return { async getProduct() { return null; } };
    },
    async priceCotoCart(cartId: string, lines: { id: string; quantity: number }[]) {
      return {
        retailer: 'coto',
        cartId,
        messages: [],
        total: { centavos: 247400, display: '$2474,00' },
        lines: lines.map((line, index) => ({
          index,
          skuId: line.id,
          name: 'Leche',
          quantity: line.quantity,
          sellerId: 'coto',
          unitPrice: { centavos: 247400, display: '$2474,00' },
          lineTotal: { centavos: 247400 * line.quantity, display: '$2474,00' },
          available: true,
        })),
      };
    },
  },
});

import type { CheckoutRecord } from '../checkout/store.ts';
import type { PoolAccount } from '../checkout/operator-pool.ts';
import type { Sql } from '../db.ts';

const {
  __resetOperatorPoolForTests,
  __seedOperatorAccountForTests,
  __useSqlPoolForTests,
  acquire,
  finishFromRecord,
  queuePosition,
  readAccount,
  spendDay,
  sweepStale,
} = await import('../checkout/operator-pool.ts');
const { __setConfigForTests } = await import('../config.ts');
const { __setCotoAdmitForTests } = await import('../checkout/coto-admit.ts');
const { postCotoRealQuote, __setCotoRealTurnReaderForTests } = await import('../checkout/coto-real-http.ts');
const {
  __setCotoRealStartForTests,
  advanceQueuedOperator,
  applyOperatorRelease,
} = await import('../checkout/coto-real-start.ts');
const { checkoutStore } = await import('../checkout/store.ts');

const ADDRESS = 'GBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYER';
const SID = '00000000-0000-4000-8000-0000000000bb';
const originalWarn = console.warn;

function account(over: Partial<PoolAccount> & Pick<PoolAccount, 'id' | 'status'>): PoolAccount {
  return {
    chain: 'coto',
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
    buyer: ADDRESS,
    amount: '1',
    amountCents: 1,
    basketHash: 'bb'.repeat(32),
    arsPerUsd: 1000,
    totalDisplay: '1',
    retailer: 'coto',
    lines: [{ name: 'Leche', skuId: 'coto-real', quantity: 1, lineTotal: '247400' }],
    handoffUrl: null,
    createdAt: Date.now(),
    checkoutKind: 'coto_real_v1',
    fulfillment: 'pickup',
    city: 'CABA',
    fulfillmentMode: { mode: 'operator' },
    mode: 'live',
    ...over,
  };
}

const cart = {
  retailer: 'coto' as const,
  cartId: 'coto-real-1',
  messages: [],
  total: { centavos: 247400, display: '$2474,00' },
  lines: [
    {
      index: 0,
      skuId: 'coto-real',
      name: 'Leche',
      quantity: 1,
      sellerId: 'coto',
      unitPrice: { centavos: 247400, display: '$2474,00' },
      lineTotal: { centavos: 247400, display: '$2474,00' },
      available: true,
    },
  ],
};

/** postgres.js with `fetch_types: false` sends a JS array parameter as text. */
function arrayLiteralSql(): { sql: Sql; calls: { text: string; values: unknown[] }[]; marker: { kind: 'in-list' } } {
  const marker = { kind: 'in-list' as const };
  const calls: { text: string; values: unknown[] }[] = [];
  const sql = ((first: unknown, ...values: unknown[]) => {
    if (Array.isArray(first) && Object.prototype.hasOwnProperty.call(first, 'raw')) {
      if (values.some((value) => Array.isArray(value))) {
        throw new Error('malformed array literal');
      }
      calls.push({ text: (first as string[]).join(' '), values });
      return [];
    }
    return marker;
  }) as unknown as Sql;
  return { sql, calls, marker };
}

function openEscrow(buyer: string) {
  return {
    buyer,
    status: 'open',
    amount: 1n,
    basketHash: 'bb'.repeat(32),
  };
}

beforeEach(() => {
  __resetOperatorPoolForTests();
  __setConfigForTests(null);
  __setCotoAdmitForTests({ flags: null });
  __setCotoRealStartForTests(null);
  __setCotoRealTurnReaderForTests(null);
  delete process.env.DATABASE_URL;
  delete process.env.SANDBOX_URL;
  delete process.env.SANDBOX_URLS;
  console.warn = originalWarn;
});

after(() => {
  console.warn = originalWarn;
  __resetOperatorPoolForTests();
  __setConfigForTests(null);
  __setCotoAdmitForTests({ flags: null });
  __setCotoRealStartForTests(null);
  __setCotoRealTurnReaderForTests(null);
});

describe('operator pool', { concurrency: 1 }, () => {
  it('OP-03 does not take a paused or off account', async () => {
    __seedOperatorAccountForTests(account({ id: 'coto-1', status: 'paused', pausedReason: 'captcha' }));
    __seedOperatorAccountForTests(account({ id: 'coto-2', status: 'off' }));
    const result = await acquire('coto', 'order-op-03', {
      reportedIds: ['coto-1', 'coto-2'],
      deadlineMs: Date.now() + 3_600_000,
    });
    assert.equal(result.kind === 'acquired', false);
    const paused = await readAccount('coto-1');
    const off = await readAccount('coto-2');
    assert.equal(paused?.status, 'paused');
    assert.equal(paused?.currentOrder, null);
    assert.equal(off?.status, 'off');
    assert.equal(off?.currentOrder, null);
  });

  it('OP-04 adds the charged total on the same day and resets it on the next', async () => {
    const now = Date.parse('2026-06-15T15:00:00Z');
    const day = spendDay(now);
    const order = 'order-op-04';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: order,
      lockedAt: now,
      spentOn: day,
      spentCentavos: 100,
    }));
    const { release } = await import('../checkout/operator-pool.ts');
    await release('coto-1', order, 'placed', 50, { now, reportedIds: ['coto-1'] });
    const sameDay = await readAccount('coto-1');
    assert.equal(sameDay?.status, 'free');
    assert.equal(sameDay?.currentOrder, null);
    assert.equal(sameDay?.spentCentavos, 150);

    const next = 'order-op-04-next';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: next,
      lockedAt: now,
      spentOn: '1999-01-01',
      spentCentavos: 150,
    }));
    await release('coto-1', next, 'placed', 20, { now, reportedIds: ['coto-1'] });
    const reset = await readAccount('coto-1');
    assert.equal(reset?.status, 'free');
    assert.equal(reset?.spentOn, day);
    assert.equal(reset?.spentCentavos, 20);
  });

  it('RU-01 release frees an account paused by this order and leaves any other pause', async () => {
    const { release } = await import('../checkout/operator-pool.ts');
    const order = 'order-ru-01';
    const paused = { id: 'coto-1', status: 'paused' as const, currentOrder: order, lockedAt: 1 };
    __seedOperatorAccountForTests(account({ ...paused, pausedReason: 'unknown_outcome' }));
    await release('coto-1', 'another', 'placed', 50);
    assert.equal((await readAccount('coto-1'))?.status, 'paused');
    await Promise.all([release('coto-1', order, 'placed', 50), release('coto-1', order, 'placed', 50)]);
    const row = await readAccount('coto-1');
    assert.deepEqual([row?.status, row?.currentOrder, row?.pausedReason, row?.spentCentavos], ['free', null, null, 50]);

    __seedOperatorAccountForTests(account({ ...paused, pausedReason: 'maintenance' }));
    await release('coto-1', order, 'placed', 50);
    assert.equal((await readAccount('coto-1'))?.pausedReason, 'maintenance');
  });

  it('RU-02 an unknown outcome only pauses the account that order is using', async () => {
    const { pauseUnknown } = await import('../checkout/operator-pool.ts');
    __seedOperatorAccountForTests(account({ id: 'coto-1', status: 'free' }));
    await pauseUnknown('coto-1', 'order-ru-02');
    assert.equal((await readAccount('coto-1'))?.status, 'free');
    __seedOperatorAccountForTests(account({ id: 'coto-1', status: 'busy', currentOrder: 'another' }));
    await pauseUnknown('coto-1', 'order-ru-02');
    assert.equal((await readAccount('coto-1'))?.status, 'busy');
    await pauseUnknown('coto-1', 'another');
    assert.deepEqual([(await readAccount('coto-1'))?.status, (await readAccount('coto-1'))?.pausedReason], ['paused', 'unknown_outcome']);
  });

  it('RU-03 under an open account screen the account is free only once the screen closes', async () => {
    const { previousScreen, release, screenReason } = await import('../checkout/operator-pool.ts');
    const order = 'order-ru-03';
    __seedOperatorAccountForTests(account({
      id: 'coto-1', status: 'paused', currentOrder: order, pausedReason: screenReason('paused', 'unknown_outcome'),
    }));
    await release('coto-1', order, 'not_attempted');
    const row = await readAccount('coto-1');
    assert.deepEqual([row?.status, row?.currentOrder], ['paused', null]);
    assert.deepEqual(previousScreen(row?.pausedReason ?? null), { status: 'free', pausedReason: null });
  });

  it('RU-03 a screen opened while the row still said busy keeps the unknown pause', async () => {
    const { pauseUnknown, previousScreen, release, screenReason } = await import('../checkout/operator-pool.ts');
    const order = 'order-ru-03b';
    const seed = () => __seedOperatorAccountForTests(account({
      id: 'coto-1', status: 'paused', currentOrder: order, pausedReason: screenReason('busy', null),
    }));
    seed();
    await pauseUnknown('coto-1', order);
    assert.deepEqual(previousScreen((await readAccount('coto-1'))?.pausedReason ?? null), { status: 'paused', pausedReason: 'unknown_outcome' });
    seed();
    await release('coto-1', order, 'not_attempted');
    assert.equal((await readAccount('coto-1'))?.currentOrder, null);
  });

  it('OP-05 gives the freed account to the oldest queued order', async () => {
    const holder = 'order-holder';
    const first = 'order-first';
    const second = 'order-second';
    const third = 'order-third';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: holder,
      lockedAt: Date.now(),
    }));
    const deadlineMs = Date.now() + 3_600_000;
    assert.equal((await acquire('coto', first, { reportedIds: ['coto-1'], deadlineMs })).kind, 'queued');
    assert.equal((await acquire('coto', second, { reportedIds: ['coto-1'], deadlineMs })).kind, 'queued');
    assert.equal((await acquire('coto', third, { reportedIds: ['coto-1'], deadlineMs })).kind, 'queued');
    const { release } = await import('../checkout/operator-pool.ts');
    await release('coto-1', holder, 'declined', 0, { reportedIds: ['coto-1'], dailyCentavos: 1_000_000_000 });
    const row = await readAccount('coto-1');
    assert.equal(row?.status, 'busy');
    assert.equal(row?.currentOrder, first);
    assert.equal(await queuePosition('coto', second), 1);
    assert.equal(await queuePosition('coto', third), 2);
  });

  it('OP-06 refuses a ticket above the per-order cap and does not open a checkout', async () => {
    __seedOperatorAccountForTests(account({ id: 'coto-1', status: 'free' }));
    __setConfigForTests({
      checkout: {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 100, daily_centavos: 100_000_000 } },
      },
    });
    __setCotoAdmitForTests({ flags: async () => true });
    __setCotoRealTurnReaderForTests(async () => undefined);
    const before = (await checkoutStore().listByBuyer(ADDRESS)).length;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((part) => String(part)).join(' '));
    };
    const res = await postCotoRealQuote(ADDRESS, cart, {
      sessionId: SID,
      postalCode: '1425',
      city: 'CABA',
      fulfillment: 'pickup',
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'Ese súper no se puede pagar desde acá.');
    assert.equal((await checkoutStore().listByBuyer(ADDRESS)).length, before);
    const row = await readAccount('coto-1');
    assert.equal(row?.status, 'free');
    assert.equal(row?.currentOrder, null);
    assert.equal(warnings.some((line) => line.includes('[checkout] fulfillment') && line.includes('cap')), true);
  });

  it('OP-07 refuses when today plus this order would pass the daily cap', async () => {
    const now = Date.now();
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'free',
      spentOn: spendDay(now),
      spentCentavos: 200_000,
    }));
    __setConfigForTests({
      checkout: {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 1_000_000, daily_centavos: 400_000 } },
      },
    });
    __setCotoAdmitForTests({ flags: async () => true });
    __setCotoRealTurnReaderForTests(async () => undefined);
    const before = (await checkoutStore().listByBuyer(ADDRESS)).length;
    const res = await postCotoRealQuote(ADDRESS, cart, {
      sessionId: SID,
      postalCode: '1425',
      city: 'CABA',
      fulfillment: 'pickup',
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'Ese súper no se puede pagar desde acá.');
    assert.equal((await checkoutStore().listByBuyer(ADDRESS)).length, before);
    const row = await readAccount('coto-1');
    assert.equal(row?.status, 'free');
    assert.equal(row?.spentCentavos, 200_000);
    assert.equal(row?.currentOrder, null);
  });

  it('OP-08 refunds the queue when the chain is off and leaves the in-flight purchase', async () => {
    const inflight = '11'.repeat(32);
    const waiting = '22'.repeat(32);
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: inflight,
      lockedAt: Date.now(),
    }));
    const queued = await acquire('coto', waiting, {
      reportedIds: ['coto-1'],
      deadlineMs: Date.now() + 2 * 3_600_000,
    });
    assert.equal(queued.kind, 'queued');
    await checkoutStore().set(record({
      orderId: inflight,
      jobId: 'job-inflight',
      operatorAccountId: 'coto-1',
    }));
    await checkoutStore().set(record({
      orderId: waiting,
      operatorQueuedAt: Date.now(),
      operatorDeadlineMs: Date.now() + 2 * 3_600_000,
    }));
    const refunds: string[] = [];
    const started: string[] = [];
    __setCotoRealStartForTests({
      readOrder: async (orderId) => openEscrow(ADDRESS).buyer ? { ...openEscrow(ADDRESS), orderId } as never : null,
      refund: async (orderId) => {
        refunds.push(orderId);
        return 'sig';
      },
      starter: async (orderId) => {
        started.push(orderId);
        return 'job-should-not-start';
      },
    });
    __setConfigForTests({ checkout: { coto: { mode: 'off' } } });
    const waitingRec = await checkoutStore().get(waiting);
    assert.ok(waitingRec);
    const res = await advanceQueuedOperator(waitingRec);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stage, 'refunded');
    assert.deepEqual(refunds, [waiting]);
    assert.deepEqual(started, []);
    const held = await readAccount('coto-1');
    assert.equal(held?.status, 'busy');
    assert.equal(held?.currentOrder, inflight);
    const inflightRec = await checkoutStore().get(inflight);
    assert.equal(inflightRec?.jobId, 'job-inflight');
    assert.equal(inflightRec?.outcome, undefined);

    const quote = await postCotoRealQuote(ADDRESS, cart, {
      postalCode: '1425',
      city: 'CABA',
      fulfillment: 'pickup',
    });
    assert.equal(quote.status, 400);
  });

  it('OP-09 keeps credentials out of the account table', () => {
    const sql = readFileSync(new URL('../../../../supabase/migrations/0015_operator_account.sql', import.meta.url), 'utf8');
    const table = sql.slice(sql.indexOf('create table operator_account'), sql.indexOf(');'));
    const columns = [...table.matchAll(/^\s*([a-z_]+)\s+/gm)].map((match) => match[1]);
    assert.ok(columns.includes('id'));
    assert.ok(columns.includes('status'));
    for (const forbidden of ['user', 'password', 'card', 'address']) {
      assert.equal(columns.includes(forbidden), false, forbidden);
    }
  });

  it('OP-10 tells the shopper a queue position and not which account', async () => {
    const buyer = Keypair.random().publicKey();
    const orderId = 'd4'.repeat(32);
    process.env.CHG_SESSION_SECRET = 'session-test-secret';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: 'ee'.repeat(32),
      lockedAt: Date.now(),
    }));
    __setConfigForTests({
      checkout: {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
      },
    });
    const started: string[] = [];
    __setCotoRealStartForTests({
      starter: async (id) => {
        started.push(id);
        return 'job-should-not-start';
      },
    });
    await checkoutStore().set(record({
      orderId,
      buyer,
      operatorQueuedAt: Date.now(),
      operatorDeadlineMs: Date.now() + 2 * 3_600_000,
      operatorAccountId: 'coto-1',
    }));
    const { mintUserToken, USER_COOKIE } = await import('../login-gate.ts');
    const cookie = `${USER_COOKIE}=${encodeURIComponent(await mintUserToken(buyer, 'session-test-secret'))}`;
    const { GET } = await import('../../app/api/checkout/status/route.ts');
    const res = await GET(new Request(`https://app.changuito.me/api/checkout/status?orderId=${orderId}`, {
      headers: { cookie },
    }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.queuePosition, 1);
    assert.equal(body.stage, 'shopping');
    const text = JSON.stringify(body);
    assert.equal(text.includes('coto-1'), false);
    assert.equal(text.includes('accountId'), false);
    assert.deepEqual(started, []);
  });

  it('OP-12 leaves an unreported account free', async () => {
    __seedOperatorAccountForTests(account({ id: 'coto-2', status: 'free' }), { reported: false });
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: 'order-held',
      lockedAt: Date.now(),
    }));
    const result = await acquire('coto', 'order-op-12', {
      reportedIds: ['coto-1'],
      deadlineMs: Date.now() + 3_600_000,
    });
    assert.equal(result.kind, 'queued');
    const hidden = await readAccount('coto-2');
    assert.equal(hidden?.status, 'free');
    assert.equal(hidden?.currentOrder, null);
  });

  it('OP-13 refunds a queued order that no longer has half an hour', async () => {
    const now = Date.now();
    const holder = 'order-op-13-holder';
    const waiting = '33'.repeat(32);
    const deadlineMs = now + 39 * 60 * 1000;
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: holder,
      lockedAt: now,
    }));
    const queued = await acquire('coto', waiting, {
      reportedIds: ['coto-1'],
      now,
      deadlineMs,
    });
    assert.equal(queued.kind, 'queued');
    await checkoutStore().set(record({
      orderId: waiting,
      operatorQueuedAt: now,
      operatorDeadlineMs: deadlineMs,
    }));
    const refunds: string[] = [];
    const started: string[] = [];
    __setCotoRealStartForTests({
      readOrder: async () => openEscrow(ADDRESS),
      refund: async (orderId) => {
        refunds.push(orderId);
        return 'sig';
      },
      starter: async (orderId) => {
        started.push(orderId);
        return 'job-should-not-start';
      },
    });
    __setConfigForTests({
      checkout: {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
      },
    });
    await applyOperatorRelease('coto-1', holder, 'declined', 0, {
      now,
      reportedIds: ['coto-1'],
      dailyCentavos: 100_000_000,
    });
    const row = await readAccount('coto-1');
    assert.equal(row?.status, 'free');
    assert.equal(row?.currentOrder, null);
    assert.deepEqual(refunds, [waiting]);
    assert.deepEqual(started, []);
    const stored = await checkoutStore().get(waiting);
    assert.equal(stored?.outcome, 'refunded');
    assert.equal(stored?.jobId, undefined);
  });

  it('OP-ARR-1 claims with the in-list helper instead of a JS array', async () => {
    const { sql, calls, marker } = arrayLiteralSql();
    __useSqlPoolForTests(sql);
    await acquire('coto', 'order-arr-1', {
      reportedIds: ['coto-1'],
      deadlineMs: Date.now() + 3_600_000,
    });
    const claim = calls.find((call) => call.text.includes('for update skip locked'));
    assert.ok(claim);
    assert.equal(claim.values.includes(marker), true);
    assert.equal(claim.values.some((value) => Array.isArray(value)), false);
  });

  it('OP-ARR-2 queues a busy account without sending a JS array', async () => {
    const { sql, calls, marker } = arrayLiteralSql();
    __useSqlPoolForTests(sql);
    const now = Date.now();
    const result = await acquire('coto', 'order-arr-2', {
      reportedIds: ['coto-1', 'coto-2'],
      now,
      deadlineMs: now + 10 * 60 * 1000,
    });
    assert.equal(result.kind, 'queued');
    const free = calls.find((call) => call.text.includes("status = 'free'") && !call.text.includes('for update'));
    assert.ok(free);
    assert.equal(free.values.includes(marker), true);
    assert.equal(free.values.some((value) => Array.isArray(value)), false);
  });

  it('finishFromRecord reads a closed checkout and skips an unknown payment', () => {
    assert.deepEqual(
      finishFromRecord(record({
        orderId: 'order-finish-refunded',
        operatorAccountId: 'coto-1',
        outcome: 'refunded',
        payment: 'not_attempted',
      })),
      { outcome: 'not_attempted', charged: 0 },
    );
    assert.deepEqual(
      finishFromRecord(record({
        orderId: 'order-finish-settled',
        operatorAccountId: 'coto-1',
        outcome: 'settled',
        payment: 'placed',
        chargedTotalCentavos: 247400,
      })),
      { outcome: 'placed', charged: 247400 },
    );
    assert.equal(
      finishFromRecord(record({
        orderId: 'order-finish-unknown',
        operatorAccountId: 'coto-1',
        outcome: 'refunded',
        payment: 'unknown',
      })),
      null,
    );
    assert.equal(
      finishFromRecord(record({
        orderId: 'order-finish-open',
        operatorAccountId: 'coto-1',
        payment: 'not_attempted',
      })),
      null,
    );
    assert.equal(
      finishFromRecord(record({
        orderId: 'order-finish-no-account',
        outcome: 'refunded',
        payment: 'not_attempted',
      })),
      null,
    );
  });

  it('sweepStale frees a 156 minute lock, keeps a 149 minute lock, and promotes the queue', async () => {
    const now = Date.now();
    const holder = 'order-stale-holder';
    const waiting = 'order-stale-next';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: holder,
      lockedAt: now - 156 * 60 * 1000,
    }));
    __seedOperatorAccountForTests(account({
      id: 'coto-2',
      status: 'busy',
      currentOrder: 'order-fresh',
      lockedAt: now - 149 * 60 * 1000,
    }));
    __seedOperatorAccountForTests(account({
      id: 'coto-3',
      status: 'paused',
      pausedReason: 'captcha',
      lockedAt: now - 200 * 60 * 1000,
    }));
    __seedOperatorAccountForTests(account({ id: 'coto-4', status: 'free' }));
    const queued = await acquire('coto', waiting, {
      reportedIds: ['coto-1', 'coto-2'],
      now,
      deadlineMs: now + 3_600_000,
    });
    assert.equal(queued.kind, 'queued');

    const freed = await sweepStale(now);
    assert.deepEqual(freed, ['coto-1']);

    const promoted = await readAccount('coto-1');
    assert.equal(promoted?.status, 'busy');
    assert.equal(promoted?.currentOrder, waiting);
    const kept = await readAccount('coto-2');
    assert.equal(kept?.status, 'busy');
    assert.equal(kept?.currentOrder, 'order-fresh');
    const paused = await readAccount('coto-3');
    assert.equal(paused?.status, 'paused');
    assert.equal(paused?.currentOrder, null);
    const free = await readAccount('coto-4');
    assert.equal(free?.status, 'free');
    assert.equal(free?.currentOrder, null);
  });

  it('an expired head does not block a free account', async () => {
    const now = Date.now();
    const head = '26af20aa' + 'ab'.repeat(28);
    const next = 'order-after-expired';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: 'order-holder-expired',
      lockedAt: now,
    }));
    assert.equal((await acquire('coto', head, {
      reportedIds: ['coto-1'],
      now,
      deadlineMs: now + 10 * 60 * 1000,
    })).kind, 'queued');
    __seedOperatorAccountForTests(account({ id: 'coto-1', status: 'free' }));
    const logs: string[] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map((part) => String(part)).join(' '));
    };
    try {
      const result = await acquire('coto', next, {
        reportedIds: ['coto-1'],
        now,
        deadlineMs: now + 3 * 60 * 60 * 1000,
      });
      assert.equal(result.kind, 'acquired');
      if (result.kind !== 'acquired') return;
      assert.equal(result.accountId, 'coto-1');
      assert.deepEqual(result.expiredOrderIds, [head]);
      assert.equal(await queuePosition('coto', head), null);
      assert.equal(await queuePosition('coto', next), null);
      const row = await readAccount('coto-1');
      assert.equal(row?.status, 'busy');
      assert.equal(row?.currentOrder, next);
      assert.deepEqual(logs, [`[operator-pool] queue=expired chain=coto order=${head.slice(0, 8)}`]);
    } finally {
      console.error = previous;
    }
  });

  it('a head still inside the margin stays ahead on a busy account', async () => {
    const now = Date.now();
    const head = 'order-margin-head';
    const next = 'order-margin-next';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: 'order-holder-margin',
      lockedAt: now,
    }));
    assert.equal((await acquire('coto', head, {
      reportedIds: ['coto-1'],
      now,
      deadlineMs: now + 90 * 60 * 1000,
    })).kind, 'queued');
    const result = await acquire('coto', next, {
      reportedIds: ['coto-1'],
      now,
      deadlineMs: now + 90 * 60 * 1000,
    });
    assert.equal(result.kind, 'queued');
    if (result.kind !== 'queued') return;
    assert.equal(result.position, 2);
    assert.deepEqual(result.expiredOrderIds, []);
    assert.equal(await queuePosition('coto', head), 1);
    assert.equal(await queuePosition('coto', next), 2);
  });

  it('a head inside the margin with a free account still goes before the new order', async () => {
    const now = Date.now();
    const head = 'order-margin-free-head';
    const next = 'order-margin-free-next';
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: 'order-holder-margin-free',
      lockedAt: now,
    }));
    assert.equal((await acquire('coto', head, {
      reportedIds: ['coto-1'],
      now,
      deadlineMs: now + 90 * 60 * 1000,
    })).kind, 'queued');
    __seedOperatorAccountForTests(account({ id: 'coto-1', status: 'free' }));
    const result = await acquire('coto', next, {
      reportedIds: ['coto-1'],
      now,
      deadlineMs: now + 90 * 60 * 1000,
    });
    assert.equal(result.kind, 'queued');
    if (result.kind !== 'queued') return;
    assert.equal(result.position, 2);
    assert.deepEqual(result.expiredOrderIds, []);
    assert.equal(await queuePosition('coto', head), 1);
    const row = await readAccount('coto-1');
    assert.equal(row?.status, 'free');
    assert.equal(row?.currentOrder, null);
  });

  it('reported ids are the union of every instance', async () => {
    process.env.SANDBOX_URLS = 'https://one.example,https://two.example';
    process.env.SANDBOX_TOKEN = 'tok';
    __seedOperatorAccountForTests(account({ id: 'coto-1', status: 'free' }));
    const fetchMock = mock.method(globalThis, 'fetch', async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://one.example')) return Response.json({ ids: ['coto-1'] });
      if (url.startsWith('https://two.example')) return Response.json({ ids: ['coto-2'] });
      return Response.json({ ids: [] });
    });
    try {
      const { fetchOperatorAccountIds } = await import('../checkout/sandbox.ts');
      const { hydrateReported, reportedSnapshot } = await import('../checkout/operator-pool.ts');
      const ids = await fetchOperatorAccountIds();
      assert.deepEqual(ids, ['coto-1', 'coto-2']);
      await hydrateReported(ids);
      assert.deepEqual([...reportedSnapshot()].sort(), ['coto-1', 'coto-2']);
    } finally {
      fetchMock.mock.restore();
      delete process.env.SANDBOX_URLS;
      delete process.env.SANDBOX_TOKEN;
    }
  });
});

describe('operator caps that are 0, unset or NaN (#212)', () => {
  it('orderFitsCaps with an undefined, NaN or 0 cap returns false and never throws', async () => {
    const { capCentavos, orderFitsCaps } = await import('../checkout/operator-pool.ts');
    for (const bad of [undefined, Number.NaN, 0, -5, null]) {
      assert.equal(capCentavos(bad), 0);
      assert.equal(orderFitsCaps('coto', 1_000, { perOrder: bad as number, daily: 100_000_000 }), false);
      assert.equal(orderFitsCaps('coto', 1_000, { perOrder: 100_000_000, daily: bad as number }), false);
    }
    assert.equal(capCentavos(250_000), 250_000);
  });
});
