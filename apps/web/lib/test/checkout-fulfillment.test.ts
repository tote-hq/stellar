import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Keypair } from '@stellar/stellar-sdk';

import { cotoPayGate } from '../checkout/coto-pay-gate.ts';
import {
  fulfillmentCheckoutMode,
  fulfillmentFor,
  operatorAvailable,
  storedFulfillmentRunnable,
  __setOperatorAvailableForTests,
  type FulfillmentContext,
} from '../checkout/mode.ts';
import { checkoutStore, type CheckoutRecord } from '../checkout/store.ts';
import {
  checkoutConfig,
  derivedCheckoutValue,
  validateCheckout,
  writeCheckoutField,
  chatDualCheckoutDemoEnabled,
  __setConfigForTests,
  type CheckoutConfig,
} from '../config.ts';
import { resetDb, type Sql } from '../db.ts';

// @types/node marks NODE_ENV readonly. The other route tests write through this cast.
const env = process.env as Record<string, string | undefined>;
delete env.DATABASE_URL;
delete env.SANDBOX_URL;
delete env.SANDBOX_TOKEN;
env.NODE_ENV = 'test';
env.CHG_SESSION_SECRET = 'session-test-secret';
env.ARS_PER_USD = '1000';

const BUYER = Keypair.random().publicKey();

mock.module(new URL('../checkout/shipping.ts', import.meta.url).href, {
  namedExports: {
    NO_DELIVERY: 'NO_DELIVERY',
    async quoteShipping() {
      return { centavos: 0, sla: 'mock' };
    },
  },
});

mock.module(new URL('../profile.ts', import.meta.url).href, {
  namedExports: {
    async getProfile() {
      return { postcode: '1425' };
    },
  },
});

function ctx(row: CheckoutConfig, manualAvailable = true): FulfillmentContext {
  return { row, manualAvailable, operatorAvailable };
}

function rowOf(values: Record<string, unknown>): CheckoutConfig {
  return checkoutConfig(values, process.env);
}

describe('checkout fulfillment FM-01…FM-22', () => {
  after(() => {
    __setConfigForTests(null);
    __setOperatorAvailableForTests(null);
    resetDb();
  });

  it('FM-01 no row and old keys off: Día dry_run, Coto off not_configured', () => {
    const row = rowOf({});
    assert.deepEqual(fulfillmentFor('dia', ctx(row)), { mode: 'dry_run' });
    assert.deepEqual(fulfillmentFor('coto', ctx(row)), { mode: 'off', reason: 'not_configured' });
  });

  it('FM-02 a malformed chain is bad_config and the other chain keeps its value', () => {
    for (const coto of [{ mode: 'self' }, 5, { mode: 'live' }]) {
      const row = rowOf({ checkout: { dia: { mode: 'self' }, coto } });
      assert.deepEqual(fulfillmentFor('coto', ctx(row)), { mode: 'off', reason: 'bad_config' });
      assert.equal(fulfillmentFor('dia', ctx(row, true)).mode, 'self');
    }
  });

  it('FM-03 both modes mock', () => {
    const row = rowOf({ checkout: { dia: { mode: 'mock' }, coto: { mode: 'mock' } } });
    assert.equal(fulfillmentFor('dia', ctx(row)).mode, 'mock');
    assert.equal(fulfillmentFor('coto', ctx(row)).mode, 'mock');
  });

  it('FM-04 Día self with the worker up maps to live', () => {
    const row = rowOf({ checkout: { dia: { mode: 'self' } } });
    const decided = fulfillmentFor('dia', ctx(row, true));
    assert.equal(decided.mode, 'self');
    assert.equal(fulfillmentCheckoutMode('dia', decided.mode), 'live');
  });

  it('FM-06 Coto operator with an account maps to coto_real_v1', () => {
    __setOperatorAvailableForTests(() => true);
    const row = rowOf({ checkout: { coto: { mode: 'operator' } } });
    const decided = fulfillmentFor('coto', ctx(row));
    assert.equal(decided.mode, 'operator');
    assert.equal(fulfillmentCheckoutMode('coto', decided.mode), 'coto_real_v1');
  });

  it('FM-07 busy Coto accounts still resolve to operator', () => {
    // Busy is not "no account". The order queues, so availability stays true.
    __setOperatorAvailableForTests(() => true);
    const row = rowOf({ checkout: { coto: { mode: 'operator' } } });
    assert.equal(fulfillmentFor('coto', ctx(row)).mode, 'operator');
  });

  it('FM-10 old keys derive mock, guided and dualDemo when the row is missing', () => {
    const row = rowOf({
      sandbox_mock: true,
      manual_checkout_enabled: true,
      chat_dual_checkout_demo: true,
      manual_checkout_flow: 'guided',
    });
    assert.equal(row.dia.mode, 'mock');
    assert.equal(row.coto.mode, 'mock');
    assert.equal(row.dia.flow, 'guided');
    assert.equal(row.dualDemo, true);
  });

  it('FM-11 a mode present on the row wins over sandbox_mock', () => {
    const row = rowOf({ checkout: { dia: { mode: 'dry_run' } }, sandbox_mock: true });
    assert.equal(fulfillmentFor('dia', ctx(row)).mode, 'dry_run');
  });

  it('FM-12 COTO_REAL_ENABLED is not read', async () => {
    process.env.COTO_REAL_ENABLED = '1';
    __setConfigForTests({ sandbox_mock: false });
    try {
      const row = checkoutConfig(await import('../config.ts').then((m) => m.getConfig()), process.env);
      assert.deepEqual(fulfillmentFor('coto', ctx(row)), { mode: 'off', reason: 'not_configured' });
      const { admitCotoRequest, __setCotoAdmitForTests } = await import('../checkout/coto-admit.ts');
      __setCotoAdmitForTests({ flags: async () => true });
      try {
        assert.equal(await admitCotoRequest(BUYER, process.env), false);
      } finally {
        __setCotoAdmitForTests({ flags: null });
      }
    } finally {
      delete process.env.COTO_REAL_ENABLED;
      __setConfigForTests(null);
    }
  });

  it('FM-13 dual demo is on only when both chains are mock', async () => {
    __setConfigForTests({
      checkout: { dual_demo: true, dia: { mode: 'mock' }, coto: { mode: 'off' } },
    });
    assert.equal(await chatDualCheckoutDemoEnabled(), false);
    __setConfigForTests({
      checkout: { dual_demo: true, dia: { mode: 'mock' }, coto: { mode: 'mock' } },
    });
    assert.equal(await chatDualCheckoutDemoEnabled(), true);
  });

  it('FM-16 Coto off is not admitted and the gate shows not_admitted', async () => {
    __setConfigForTests({ checkout: { coto: { mode: 'off' } } });
    const { admitCotoRequest, __setCotoAdmitForTests } = await import('../checkout/coto-admit.ts');
    __setCotoAdmitForTests({ flags: async () => true });
    try {
      const admitted = await admitCotoRequest(BUYER);
      assert.equal(admitted, false);
      assert.equal(cotoPayGate({
        admission: admitted ? 'allowed' : 'denied',
        orderState: 'open',
        readOnly: false,
        dualCheckout: false,
        cart: { lines: [{ available: true, quantity: 1 }], total: { centavos: 100 } },
      }), 'not_admitted');
    } finally {
      __setCotoAdmitForTests({ flags: null });
    }
  });

  it('FM-19 an absent Día chain is derived from the old key', () => {
    const row = rowOf({
      checkout: { coto: { mode: 'off' } },
      manual_checkout_enabled: true,
    });
    assert.equal(fulfillmentFor('dia', ctx(row, true)).mode, 'self');
  });

  it('FM-20 the first field write creates the row and leaves the other fields as they were', async () => {
    const queries: { text: string; values: unknown[] }[] = [];
    const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: strings.join('?'), values });
      return Promise.resolve([]);
    };
    (sql as { json?: (value: unknown) => unknown }).json = (value: unknown) => value;
    resetDb(sql as unknown as Sql);
    __setConfigForTests({ manual_checkout_enabled: true, manual_checkout_flow: 'guided' });
    const before = checkoutConfig({ manual_checkout_enabled: true, manual_checkout_flow: 'guided' });
    await writeCheckoutField('coto.mode', 'operator');
    const { getConfig } = await import('../config.ts');
    const afterRow = checkoutConfig(await getConfig());
    assert.equal(afterRow.coto.mode, 'operator');
    assert.equal(afterRow.dia.mode, before.dia.mode);
    assert.equal(afterRow.dia.flow, before.dia.flow);
    assert.equal(afterRow.mockFail, before.mockFail);
    assert.equal(afterRow.dualDemo, before.dualDemo);
    assert.deepEqual(afterRow.caps, before.caps);
    assert.match(queries[0]?.text ?? '', /insert into config/i);
    assert.match(queries[0]?.text ?? '', /jsonb_set/i);
    assert.equal(validateCheckout(derivedCheckoutValue({})).ok, true);
  });

  it('FM-21 Día operator resolves when an account can run', () => {
    // Issue 7 removes the temporary not_implemented pin. No reported account
    // is DO-06, which refuses before the lock.
    const row = rowOf({ checkout: { dia: { mode: 'operator' } } });
    assert.deepEqual(fulfillmentFor('dia', ctx(row)), { mode: 'operator' });
  });

  it('FM-22 a partial row from the pre-merge set keeps Día on the old key', () => {
    const row = rowOf({
      checkout: { coto: { mode: 'operator' } },
      manual_checkout_enabled: true,
    });
    assert.equal(fulfillmentFor('coto', ctx(row)).mode, 'operator');
    assert.equal(fulfillmentFor('dia', ctx(row, true)).mode, 'self');
  });

  it('refuses coto.mode self and a negative cap', () => {
    assert.equal(validateCheckout({ coto: { mode: 'self' } }).ok, false);
    assert.equal(validateCheckout({ caps: { coto: { daily_centavos: -1 } } }).ok, false);
    const script = fileURLToPath(new URL('../../../../scripts/config.mjs', import.meta.url));
    const ran = spawnSync(process.execPath, [script, 'set', 'checkout', '{"coto":{"mode":"self"}}'], {
      encoding: 'utf8',
    });
    assert.equal(ran.status, 2);
    assert.match(ran.stderr, /coto\.mode must be off, mock or operator/);
  });

  it('FM-18 a stored mock still runs when the row later says dry_run', () => {
    const current = fulfillmentFor('dia', ctx(rowOf({ checkout: { dia: { mode: 'dry_run' } } })));
    assert.equal(storedFulfillmentRunnable('mock', current), true);
    assert.equal(current.mode, 'dry_run');
  });
});

describe('quote and start routes', () => {
  let POST: (req: Request) => Promise<Response>;
  let cookie: string;
  const logs: unknown[][] = [];
  const originalWarn = console.warn;

  before(async () => {
    const { mintUserToken, USER_COOKIE } = await import('../login-gate.ts');
    cookie = `${USER_COOKIE}=${encodeURIComponent(await mintUserToken(BUYER, 'session-test-secret'))}`;
    ({ POST } = await import('../../app/api/checkout/quote/route.ts'));
  });

  after(async () => {
    console.warn = originalWarn;
    __setConfigForTests(null);
    __setOperatorAvailableForTests(null);
    const { __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    __setCotoRealStartForTests(null);
    const { __setCheckoutStartForTests } = await import('../../app/api/checkout/start/route.ts');
    __setCheckoutStartForTests(null);
  });

  function ask(body: unknown) {
    logs.length = 0;
    console.warn = (...args: unknown[]) => {
      logs.push(args);
    };
    return POST(new Request('https://app.changuito.me/api/checkout/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    }));
  }

  const cart = {
    retailer: 'dia',
    cartId: 'dia-fm',
    lines: [{
      index: 0,
      skuId: 'sku-1',
      name: 'Leche',
      quantity: 1,
      sellerId: 'dia',
      unitPrice: { centavos: 1000, display: '$10' },
      lineTotal: { centavos: 1000, display: '$10' },
      available: true,
    }],
    total: { centavos: 1000, display: '$10' },
    messages: [],
  };

  it('FM-05 self without the worker is 503, locks nothing, and never dry_run', async () => {
    __setConfigForTests({ checkout: { dia: { mode: 'self' } } });
    const before = (await checkoutStore().listByBuyer(BUYER)).length;
    const res = await ask({ cart, location: { postalCode: '1425' } });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, 'El navegador de pago no está disponible. Probá más tarde.');
    assert.equal(body.mode, undefined);
    assert.equal((await checkoutStore().listByBuyer(BUYER)).length, before);
    assert.match(logs.map((parts) => parts.join(' ')).join('\n'), /manual_unavailable/);
  });

  it('FM-14 Día off refuses the quote in Spanish and locks nothing', async () => {
    __setConfigForTests({ checkout: { dia: { mode: 'off' } } });
    const before = (await checkoutStore().listByBuyer(BUYER)).length;
    const res = await ask({ cart, location: { postalCode: '1425' } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /Día/);
    assert.equal(body.orderId, undefined);
    assert.equal((await checkoutStore().listByBuyer(BUYER)).length, before);
  });

  it('FM-15 Día mock does not make a Coto quote mock', async () => {
    __setConfigForTests({ checkout: { dia: { mode: 'mock' }, coto: { mode: 'off' } } });
    const dia = await ask({ cart, location: { postalCode: '1425' }, handoffUrl: 'https://dia.test/cart' });
    assert.equal(dia.status, 200);
    assert.equal((await dia.json()).mode, 'mock');
    const cotoCart = { ...cart, retailer: 'coto', cartId: 'coto-fm' };
    const coto = await ask({
      cart: cotoCart,
      checkoutKind: 'coto_real_v1',
      postalCode: '1425',
      city: 'CABA',
      fulfillment: 'pickup',
    });
    assert.equal(coto.status, 400);
    assert.equal((await coto.json()).mode, undefined);
  });

  it('FM-08 operator with no account is refused before the lock', async () => {
    __setConfigForTests({ checkout: { coto: { mode: 'operator' } } });
    __setOperatorAvailableForTests(() => false);
    const { postCotoRealQuote } = await import('../checkout/coto-real-http.ts');
    const before = (await checkoutStore().listByBuyer(BUYER)).length;
    logs.length = 0;
    console.warn = (...args: unknown[]) => {
      logs.push(args);
    };
    const res = await postCotoRealQuote(BUYER, { ...cart, retailer: 'coto' }, { fulfillment: 'pickup' });
    assert.equal(res.status, 400);
    assert.equal((await checkoutStore().listByBuyer(BUYER)).length, before);
    assert.match(logs.map((parts) => parts.join(' ')).join('\n'), /no_operator_account/);
  });

  it('FM-17 a quoted operator order refunds when Coto is turned off', async () => {
    const orderId = 'ab'.repeat(32);
    const basket = 'cd'.repeat(32);
    const refunds: string[] = [];
    const starts: unknown[] = [];
    const { startCotoRealCheckout, __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    __setCotoRealStartForTests({
      readOrder: async () => ({ buyer: BUYER, status: 'open', amount: 10n, basketHash: basket }),
      refund: async () => {
        refunds.push(orderId);
        return 'refund-sig';
      },
      starter: async () => {
        starts.push(true);
        return 'job-should-not-run';
      },
    });
    __setConfigForTests({ checkout: { coto: { mode: 'off' } } });
    const rec: CheckoutRecord = {
      checkoutKind: 'coto_real_v1',
      orderId,
      buyer: BUYER,
      amount: '10',
      amountCents: 1,
      basketHash: basket,
      arsPerUsd: 1000,
      totalDisplay: '10',
      retailer: 'coto',
      lines: [{ name: 'Leche', skuId: 'sku', quantity: 1, lineTotal: '10' }],
      handoffUrl: null,
      createdAt: Date.now(),
      mode: 'live',
      fulfillment: 'pickup',
      city: 'CABA',
      fulfillmentMode: { mode: 'operator' },
    };
    await checkoutStore().set(rec);
    const res = await startCotoRealCheckout(rec, 'sig');
    assert.equal(res.status, 200);
    assert.deepEqual(refunds, [orderId]);
    assert.equal(starts.length, 0);
    assert.equal(rec.jobId, undefined);
    assert.equal(rec.outcome, 'refunded');
    const body = await res.json();
    assert.equal(body.stage, 'refunded');
  });

  it('FM-18 start runs the stored mock and does not switch to dry_run', async () => {
    const orderId = 'ef'.repeat(32);
    const basket = '12'.repeat(32);
    const calls: unknown[][] = [];
    const { POST: start, __setCheckoutStartForTests } = await import('../../app/api/checkout/start/route.ts');
    __setCheckoutStartForTests({
      readOrder: async () => ({ buyer: BUYER, status: 'open', amount: 100n, basketHash: basket }),
      startJob: async (...args: unknown[]) => {
        calls.push(args);
        return 'job-mock-1';
      },
    });
    __setConfigForTests({ checkout: { dia: { mode: 'dry_run' } } });
    await checkoutStore().set({
      orderId,
      buyer: BUYER,
      amount: '100',
      amountCents: 100,
      basketHash: basket,
      arsPerUsd: 1000,
      totalDisplay: '$10',
      retailer: 'dia',
      lines: [{ name: 'Leche', skuId: 'sku', quantity: 1, lineTotal: '$10' }],
      handoffUrl: null,
      createdAt: Date.now(),
      mode: 'mock',
      postalCode: '1425',
      fulfillmentMode: { mode: 'mock' },
    });
    const res = await start(new Request('https://app.changuito.me/api/checkout/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        orderId,
        dia: { email: 'a@b.co', password: 'secret', dni: '30123456' },
      }),
    }));
    assert.equal(res.status, 200);
    const flags = calls[0]?.[4] as { mock?: boolean } | undefined;
    const demo = calls[0]?.[6] as { demo?: boolean } | undefined;
    assert.equal(flags?.mock, true);
    assert.equal(demo, undefined);
    const stored = await checkoutStore().get(orderId);
    assert.equal(stored?.mode, 'mock');
    assert.equal(stored?.jobId, 'job-mock-1');
  });
});
