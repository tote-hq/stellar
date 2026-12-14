import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { checkoutStore, type CheckoutRecord } from '../checkout/store.ts';

delete process.env.DATABASE_URL;

const ORDER = 'ab'.repeat(32);
const BASKET = 'cd'.repeat(32);
const BUYER = 'GBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYER';
const SENTINEL = 'SENTINEL-CARD-VALUE';

function record(): CheckoutRecord {
  return {
    checkoutKind: 'coto_real_v1',
    orderId: ORDER,
    buyer: BUYER,
    amount: '10000000',
    amountCents: 1000,
    basketHash: BASKET,
    arsPerUsd: 1000,
    totalDisplay: '247420',
    retailer: 'coto',
    lines: [{ name: 'Leche', skuId: 'sku-1', quantity: 1, lineTotal: '247400' }],
    handoffUrl: null,
    createdAt: Date.now(),
    mode: 'live',
    fulfillment: 'pickup',
    city: 'CABA',
  };
}

describe('coto real start', () => {
  after(async () => {
    const { __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    __setCotoRealStartForTests(null);
  });

  it('stores the sandbox job id when no card row exists', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const calls: unknown[] = [];
    __setCotoRealStartForTests({
      readOrder: async () => ({
        buyer: BUYER,
        status: 'open',
        amount: 10_000_000n,
        basketHash: BASKET,
      }),
      catalog: async () => null,
      starter: async (orderId, items, input) => {
        calls.push({ orderId, items, input });
        return 'job-real-1';
      },
    });
    const rec = record();
    const res = await startCotoRealCheckout(rec, 'sig');
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    const sent = calls[0] as { input: Record<string, unknown> };
    assert.equal('card' in sent.input, false);
    assert.equal(JSON.stringify(calls).includes(SENTINEL), false);
    assert.equal(JSON.stringify(calls).includes('pan'), false);
    assert.equal(rec.jobId, 'job-real-1');
    assert.notEqual(rec.jobId, 'none');
    assert.equal(rec.error, undefined);
    const stored = await checkoutStore().get(ORDER);
    assert.equal(stored?.jobId, 'job-real-1');
    assert.equal(stored?.error, undefined);
    const body = await res.json();
    assert.equal(JSON.stringify(body).includes(SENTINEL), false);
    assert.equal(body.stage, 'shopping');
  });

  it('sends the catalog url when the exact product has one and leaves it out when it does not', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const calls: { items: { name: string; sku: string; url?: string }[] }[] = [];
    __setCotoRealStartForTests({
      readOrder: async () => ({
        buyer: BUYER,
        status: 'open',
        amount: 10_000_000n,
        basketHash: BASKET,
      }),
      catalog: async (skuId) => {
        if (skuId === 'sku-1') return { url: 'https://www.coto.com.ar/product/leche' };
        if (skuId === 'sku-blank') return { url: '   ' };
        if (skuId === 'sku-down') throw new Error('catalog down');
        return null;
      },
      starter: async (_orderId, items) => {
        calls.push({ items });
        return 'job-urls';
      },
    });
    const rec = record();
    rec.orderId = '12'.repeat(32);
    rec.lines = [
      { name: 'Leche', skuId: 'sku-1', quantity: 1, lineTotal: '100' },
      { name: 'Manteca TONADITA 100 g', skuId: 'sku-2', quantity: 1, lineTotal: '100' },
      { name: 'Pan', skuId: 'sku-blank', quantity: 1, lineTotal: '100' },
      { name: 'Huevos', skuId: 'sku-down', quantity: 1, lineTotal: '100' },
    ];
    const res = await startCotoRealCheckout(rec, 'sig');
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    const items = calls[0]!.items;
    assert.equal(items[0]?.url, 'https://www.coto.com.ar/product/leche');
    assert.equal('url' in items[1]!, false);
    assert.equal('url' in items[2]!, false);
    assert.equal('url' in items[3]!, false);
    assert.equal(JSON.stringify(items).includes('/producto/'), false);
    assert.equal(JSON.stringify(items).includes('sku-2'), true);
  });

  it('still records jobId none when the sandbox start throws', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    __setCotoRealStartForTests({
      readOrder: async () => ({
        buyer: BUYER,
        status: 'open',
        amount: 10_000_000n,
        basketHash: BASKET,
      }),
      catalog: async () => null,
      starter: async () => {
        throw new Error('sandbox answered 422');
      },
    });
    const rec = record();
    rec.orderId = 'ef'.repeat(32);
    const res = await startCotoRealCheckout(rec, undefined);
    assert.equal(res.status, 200);
    assert.equal(rec.jobId, 'none');
    assert.equal(rec.error, 'No pudimos arrancar la compra.');
    const stored = await checkoutStore().get(rec.orderId);
    assert.equal(stored?.jobId, 'none');
  });

  it('a sandbox throw logs the error name and message and leaves them off the shopper JSON', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const logs: unknown[][] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args);
    };
    const thrown = new Error('sandbox answered 422');
    thrown.name = 'SandboxStartError';
    try {
      __setCotoRealStartForTests({
        readOrder: async () => ({
          buyer: BUYER,
          status: 'open',
          amount: 10_000_000n,
          basketHash: BASKET,
        }),
        catalog: async () => null,
        starter: async () => {
          throw thrown;
        },
      });
      const rec = record();
      rec.orderId = 'a1'.repeat(32);
      rec.lines = [{ name: SENTINEL, skuId: 'sku-1', quantity: 1, lineTotal: '247400' }];
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type')?.includes('application/json'), true);
      const body = await res.json() as { error?: string | null; stage?: string };
      const logged = logs.map((parts) => parts.map((part) => String(part)).join(' ')).join('\n');
      assert.match(logged, /SandboxStartError/);
      assert.match(logged, /sandbox answered 422/);
      assert.equal(logged.includes(SENTINEL), false);
      assert.equal(logged.includes('\n'), false);
      const shopper = JSON.stringify(body);
      assert.equal(shopper.includes(SENTINEL), false);
      assert.equal(shopper.includes('sandbox answered 422'), false);
      assert.equal(shopper.includes('SandboxStartError'), false);
      assert.equal(shopper.includes('at '), false);
      assert.equal(body.stage, 'shopping');
      assert.equal(body.error, 'No pudimos arrancar la compra.');
      assert.equal(rec.jobId, 'none');
      assert.equal(rec.error, 'No pudimos arrancar la compra.');
      assert.equal(rec.resultCode, 'SandboxStartError');
      assert.equal(rec.resultMessage, 'sandbox answered 422');
    } finally {
      console.error = previous;
    }
  });

  it('a throw outside the sandbox catch logs the error name and message and returns JSON', async () => {
    const { POST } = await import('../../app/api/checkout/start/route.ts');
    const { __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const { __setConfigForTests } = await import('../config.ts');
    const { __setCotoAdmitForTests } = await import('../checkout/coto-admit.ts');
    const { mintUserToken, USER_COOKIE, sessionSecret } = await import('../login-gate.ts');
    const logs: unknown[][] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args);
    };
    const thrown = new Error('malformed array literal: "coto-1"');
    thrown.name = 'PostgresError';
    const orderId = 'b2'.repeat(32);
    try {
      __setConfigForTests({ checkout: { coto: { mode: 'operator' } } });
      __setCotoAdmitForTests({ flags: async () => true });
      __setCotoRealStartForTests({
        readOrder: async () => {
          throw thrown;
        },
      });
      const rec = record();
      rec.orderId = orderId;
      rec.lines = [{ name: SENTINEL, skuId: 'sku-1', quantity: 1, lineTotal: '247400' }];
      await checkoutStore().set(rec);
      const token = await mintUserToken(BUYER, sessionSecret());
      const res = await POST(new Request('https://app.changuito.me/api/checkout/start', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${USER_COOKIE}=${encodeURIComponent(token)}`,
        },
        body: JSON.stringify({
          orderId,
          openSig: SENTINEL,
          dia: { email: 'a@b.co', password: SENTINEL, dni: '30123456' },
        }),
      }));
      assert.equal(res.status, 500);
      assert.equal(res.headers.get('content-type')?.includes('application/json'), true);
      const body = await res.json() as { error?: string; code?: string };
      assert.equal(body.code, 'start_failed');
      assert.deepEqual(logs, [['[checkout/start]', 'PostgresError', 'malformed array literal: "coto-1"']]);
      const shopper = JSON.stringify(body);
      assert.equal(shopper.includes(SENTINEL), false);
      assert.equal(shopper.includes('30123456'), false);
      assert.equal(shopper.includes('malformed array literal'), false);
      assert.equal(shopper.includes('PostgresError'), false);
      assert.equal(shopper.includes('at '), false);
      assert.equal(body.error, 'No pudimos arrancar la compra.');
    } finally {
      console.error = previous;
      __setCotoRealStartForTests(null);
      __setConfigForTests(null);
      __setCotoAdmitForTests({ flags: null });
    }
  });

  it('operator start with caps at 0 refunds with a JSON body (#212)', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const { __resetOperatorPoolForTests } = await import('../checkout/operator-pool.ts');
    const { __setConfigForTests } = await import('../config.ts');
    const orderId = 'e1'.repeat(32);
    const refunds: string[] = [];
    const started: string[] = [];
    __resetOperatorPoolForTests();
    __setConfigForTests({
      checkout: { coto: { mode: 'operator' }, caps: { coto: { per_order_centavos: 0, daily_centavos: 0 } } },
    });
    __setCotoRealStartForTests({
      readOrder: async () => openOrder(),
      catalog: async () => null,
      refund: async (id) => {
        refunds.push(id);
        return 'ff'.repeat(32);
      },
      starter: async (id) => {
        started.push(id);
        return 'job-should-not-start';
      },
    });
    try {
      const rec = recordFor(orderId);
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.headers.get('content-type')?.includes('application/json'), true);
      const body = await res.json() as { stage?: string };
      assert.equal(body.stage, 'refunded');
      assert.deepEqual(refunds, [orderId]);
      assert.deepEqual(started, []);
      const stored = await checkoutStore().get(orderId);
      assert.equal(stored?.outcome, 'refunded');
    } finally {
      await clearOperatorFixtures();
    }
  });

  it('a throw in the operator gate returns JSON and a refund stage, never an empty 500 (#212)', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const { __setConfigForTests } = await import('../config.ts');
    const orderId = 'e2'.repeat(32);
    const refunds: string[] = [];
    const logs: string[] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map((part) => String(part)).join(' '));
    };
    __setConfigForTests({
      checkout: {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
      },
    });
    const thrown = new Error('pool row ' + SENTINEL);
    thrown.name = 'PoolFailed';
    __setCotoRealStartForTests({
      readOrder: async () => openOrder(),
      catalog: async () => null,
      acquire: async () => {
        throw thrown;
      },
      refund: async (id) => {
        refunds.push(id);
        return 'ff'.repeat(32);
      },
    });
    try {
      const rec = recordFor(orderId);
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.status, 200);
      const body = await res.json() as { stage?: string };
      assert.equal(body.stage, 'refunded');
      assert.deepEqual(refunds, [orderId]);
      assert.equal(logs.some((line) => line.includes('PoolFailed')), true);
      assert.equal(logs.join('\n').includes(SENTINEL), false);
    } finally {
      console.error = previous;
      await clearOperatorFixtures();
    }
  });

  it('a refund that throws after a gate throw leaves jobId none and a JSON shopping body (#212)', async () => {
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const { __setConfigForTests } = await import('../config.ts');
    const orderId = 'e3'.repeat(32);
    const previous = console.error;
    console.error = () => {};
    __setConfigForTests({
      checkout: {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
      },
    });
    __setCotoRealStartForTests({
      readOrder: async () => openOrder(),
      catalog: async () => null,
      acquire: async () => {
        throw new Error('pool down');
      },
      refund: async () => {
        throw new Error('rpc down');
      },
    });
    try {
      const rec = recordFor(orderId);
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.status, 200);
      const body = await res.json() as { stage?: string; error?: string };
      assert.equal(body.stage, 'shopping');
      assert.equal(body.error, 'No pudimos arrancar la compra.');
      const stored = await checkoutStore().get(orderId);
      assert.equal(stored?.jobId, 'none');
      assert.equal(stored?.error, 'No pudimos arrancar la compra.');
      assert.equal(stored?.outcome, undefined);
    } finally {
      console.error = previous;
      await clearOperatorFixtures();
    }
  });

  it('refunds an expired queued order with no outcome and no job once', async () => {
    const head = '26af20aa' + 'ab'.repeat(28);
    const orderId = 'b1'.repeat(32);
    const refunds: string[] = [];
    await seedStaleHeads([head]);
    await checkoutStore().set(recordFor(head));
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    __setCotoRealStartForTests({
      readOrder: async () => openOrder(),
      catalog: async () => null,
      refund: async (id) => {
        refunds.push(id);
        return 'sig';
      },
      starter: async () => 'job-after-expired',
    });
    try {
      const rec = recordFor(orderId);
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.status, 200);
      assert.deepEqual(refunds, [head]);
      assert.equal(rec.jobId, 'job-after-expired');
      const stored = await checkoutStore().get(head);
      assert.equal(stored?.outcome, 'refunded');
      assert.equal(stored?.jobId, undefined);
    } finally {
      await clearOperatorFixtures();
    }
  });

  it('does not refund an expired queued order that already has an outcome or a job', async () => {
    const withOutcome = '26af20bb' + 'cd'.repeat(28);
    const withJob = '26af20cc' + 'ef'.repeat(28);
    const orderId = 'b2'.repeat(32);
    const refunds: string[] = [];
    await seedStaleHeads([withOutcome, withJob]);
    await checkoutStore().set(recordFor(withOutcome, { outcome: 'refunded' }));
    await checkoutStore().set(recordFor(withJob, { jobId: 'job-existing' }));
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    __setCotoRealStartForTests({
      readOrder: async () => openOrder(),
      catalog: async () => null,
      refund: async (id) => {
        refunds.push(id);
        return 'sig';
      },
      starter: async () => 'job-after-guard',
    });
    try {
      const rec = recordFor(orderId);
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.status, 200);
      assert.deepEqual(refunds, []);
      assert.equal(rec.jobId, 'job-after-guard');
      const outcomeRow = await checkoutStore().get(withOutcome);
      const jobRow = await checkoutStore().get(withJob);
      assert.equal(outcomeRow?.outcome, 'refunded');
      assert.equal(outcomeRow?.jobId, undefined);
      assert.equal(jobRow?.jobId, 'job-existing');
      assert.equal(jobRow?.outcome, undefined);
    } finally {
      await clearOperatorFixtures();
    }
  });

  it('a refund that throws does not fail the start', async () => {
    const head = '26af20dd' + 'ab'.repeat(28);
    const orderId = 'b3'.repeat(32);
    const logs: string[] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map((part) => String(part)).join(' '));
    };
    await seedStaleHeads([head]);
    await checkoutStore().set(recordFor(head));
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const thrown = new Error('escrow refund failed');
    thrown.name = 'RefundFailed';
    __setCotoRealStartForTests({
      readOrder: async () => openOrder(),
      catalog: async () => null,
      refund: async () => {
        throw thrown;
      },
      starter: async () => 'job-after-throw',
    });
    try {
      const rec = recordFor(orderId);
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.status, 200);
      assert.equal(rec.jobId, 'job-after-throw');
      const body = await res.json() as { stage?: string };
      assert.equal(body.stage, 'shopping');
      assert.equal(logs.some((line) => line.includes('RefundFailed')), true);
    } finally {
      console.error = previous;
      await clearOperatorFixtures();
    }
  });

  it('no instance for the claimed account keeps the order queued and charges nothing', async () => {
    const orderId = 'c4'.repeat(32);
    const refunds: string[] = [];
    const fetched: string[] = [];
    const originalFetch = globalThis.fetch;
    process.env.SANDBOX_URLS = 'https://one.example,https://two.example';
    process.env.SANDBOX_TOKEN = 'tok';
    delete process.env.SANDBOX_URL;
    delete process.env.DATABASE_URL;
    const { __resetOperatorPoolForTests, __seedOperatorAccountForTests } = await import('../checkout/operator-pool.ts');
    const { __setConfigForTests } = await import('../config.ts');
    __resetOperatorPoolForTests();
    __setConfigForTests({
      checkout: {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
      },
    });
    __seedOperatorAccountForTests({
      id: 'coto-2',
      chain: 'coto',
      status: 'busy',
      currentOrder: orderId,
      pausedReason: null,
      lockedAt: Date.now(),
      spentOn: null,
      spentCentavos: 0,
    });
    globalThis.fetch = async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith('/accounts')) {
        const ids = url.startsWith('https://one.example') ? ['coto-1'] : [];
        return Response.json({ ids });
      }
      return Response.json({ job_id: 'should-not-start' });
    };
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    __setCotoRealStartForTests({
      readOrder: async () => openOrder(),
      catalog: async () => null,
      refund: async (id) => {
        refunds.push(id);
        return 'sig';
      },
    });
    try {
      const rec = recordFor(orderId);
      const res = await startCotoRealCheckout(rec, 'sig');
      assert.equal(res.status, 200);
      const body = await res.json() as { stage?: string; error?: string | null };
      assert.equal(body.stage, 'shopping');
      assert.equal(body.error ?? null, null);
      assert.equal(rec.jobId, undefined);
      assert.equal(typeof rec.operatorQueuedAt, 'number');
      assert.equal(rec.outcome, undefined);
      assert.deepEqual(refunds, []);
      assert.equal(fetched.some((url) => url.includes('/jobs')), false);
      const stored = await checkoutStore().get(orderId);
      assert.equal(stored?.jobId, undefined);
      assert.equal(stored?.outcome, undefined);
      assert.equal(typeof stored?.operatorQueuedAt, 'number');
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.SANDBOX_URLS;
      delete process.env.SANDBOX_TOKEN;
      await clearOperatorFixtures();
    }
  });
});

function recordFor(orderId: string, over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  const rec = record();
  rec.orderId = orderId;
  rec.fulfillmentMode = { mode: 'operator' };
  return { ...rec, ...over, orderId };
}

function openOrder() {
  return {
    buyer: BUYER,
    status: 'open',
    amount: 10_000_000n,
    basketHash: BASKET,
    deadline: Math.floor(Date.now() / 1000) + 7_200,
  };
}

async function seedStaleHeads(orderIds: string[]): Promise<void> {
  const { __resetOperatorPoolForTests, __seedOperatorAccountForTests, acquire } = await import('../checkout/operator-pool.ts');
  const { __setConfigForTests } = await import('../config.ts');
  delete process.env.SANDBOX_URL;
  delete process.env.DATABASE_URL;
  __resetOperatorPoolForTests();
  __setConfigForTests({
    checkout: {
      coto: { mode: 'operator' },
      caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
    },
  });
  const now = Date.now();
  __seedOperatorAccountForTests({
    id: 'coto-1',
    chain: 'coto',
    status: 'busy',
    currentOrder: 'order-holder-stale',
    pausedReason: null,
    lockedAt: now,
    spentOn: null,
    spentCentavos: 0,
  });
  for (const orderId of orderIds) {
    const queued = await acquire('coto', orderId, {
      reportedIds: ['coto-1'],
      now,
      deadlineMs: now + 10 * 60 * 1000,
    });
    assert.equal(queued.kind, 'queued');
  }
  __seedOperatorAccountForTests({
    id: 'coto-1',
    chain: 'coto',
    status: 'free',
    currentOrder: null,
    pausedReason: null,
    lockedAt: null,
    spentOn: null,
    spentCentavos: 0,
  });
}

async function clearOperatorFixtures(): Promise<void> {
  const { __resetOperatorPoolForTests } = await import('../checkout/operator-pool.ts');
  const { __setConfigForTests } = await import('../config.ts');
  const { __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
  __resetOperatorPoolForTests();
  __setConfigForTests(null);
  __setCotoRealStartForTests(null);
}
