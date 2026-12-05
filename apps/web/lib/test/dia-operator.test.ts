import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

import { checkoutStore } from '../checkout/store.ts';
import { __setConfigForTests } from '../config.ts';
import { __setCotoAdmitForTests } from '../checkout/coto-admit.ts';
import { __setOperatorAvailableForTests } from '../checkout/mode.ts';
import {
  __resetOperatorPoolForTests,
  __seedOperatorAccountForTests,
  type PoolAccount,
} from '../checkout/operator-pool.ts';

const env = process.env as Record<string, string | undefined>;
delete env.DATABASE_URL;
delete env.SANDBOX_URL;
delete env.SANDBOX_TOKEN;
env.NODE_ENV = 'test';
env.CHG_SESSION_SECRET = 'session-test-secret';
env.ARS_PER_USD = '1000';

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

mock.module('@changuito/mcp/compare', {
  namedExports: {
    cotoPricer() {
      return { async getProduct() { return null; } };
    },
    async compareDiaToCoto() {
      return { rows: [] };
    },
    async priceCotoCart(cartId: string, lines: { id: string; quantity: number }[]) {
      const unit = cartId === 'home-low' ? 2_999_999 : 100_000;
      return {
        retailer: 'coto',
        cartId,
        messages: [],
        total: { centavos: unit, display: String(unit) },
        lines: lines.map((line, index) => ({
          index,
          skuId: line.id,
          name: 'Leche',
          quantity: line.quantity,
          sellerId: 'coto',
          unitPrice: { centavos: unit, display: String(unit) },
          lineTotal: { centavos: unit * line.quantity, display: String(unit * line.quantity) },
          available: true,
        })),
      };
    },
  },
});

const BUYER = Keypair.random().publicKey();
const CAPS = { per_order_centavos: 50_000_000, daily_centavos: 50_000_000 };

function cotoAccount(): PoolAccount {
  return {
    id: 'coto-1',
    chain: 'coto',
    status: 'free',
    currentOrder: null,
    pausedReason: null,
    lockedAt: null,
    spentOn: null,
    spentCentavos: 0,
  };
}

function diaCart(centavos: number) {
  return {
    retailer: 'dia' as const,
    cartId: `dia-${centavos}`,
    lines: [{
      index: 0,
      skuId: 'sku-1',
      name: 'Leche',
      quantity: 1,
      sellerId: 'dia',
      unitPrice: { centavos, display: String(centavos) },
      lineTotal: { centavos, display: String(centavos) },
      available: true,
    }],
    total: { centavos, display: String(centavos) },
    messages: [],
  };
}

function cotoCart(cartId: string) {
  return {
    retailer: 'coto' as const,
    cartId,
    lines: [{
      index: 0,
      skuId: 'coto-1',
      name: 'Leche',
      quantity: 1,
      sellerId: 'coto',
      unitPrice: { centavos: 1, display: '1' },
      lineTotal: { centavos: 1, display: '1' },
      available: true,
    }],
    total: { centavos: 1, display: '1' },
    messages: [],
  };
}

describe('Día operator DO-06 DO-08 DO-09', () => {
  let cookie = '';
  let POST: (req: Request) => Promise<Response>;
  const logs: unknown[][] = [];
  const originalWarn = console.warn;

  before(async () => {
    const { mintUserToken, USER_COOKIE } = await import('../login-gate.ts');
    cookie = `${USER_COOKIE}=${encodeURIComponent(await mintUserToken(BUYER, 'session-test-secret'))}`;
    ({ POST } = await import('../../app/api/checkout/quote/route.ts'));
  });

  after(() => {
    console.warn = originalWarn;
    __setConfigForTests(null);
    __setOperatorAvailableForTests(null);
    __setCotoAdmitForTests({ flags: null });
    __resetOperatorPoolForTests();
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

  it('DO-06 no reported Día account is refused before the lock', async () => {
    __resetOperatorPoolForTests();
    __setOperatorAvailableForTests(null);
    __seedOperatorAccountForTests(cotoAccount());
    __setConfigForTests({
      checkout: { dia: { mode: 'operator' }, caps: { dia: CAPS, coto: CAPS } },
    });
    const before = (await checkoutStore().listByBuyer(BUYER)).length;
    const res = await ask({ cart: diaCart(1_200_000), location: { postalCode: '1425' }, fulfillment: 'pickup' });
    assert.equal(res.status, 400);
    assert.equal((await checkoutStore().listByBuyer(BUYER)).length, before);
    assert.match(logs.map((parts) => parts.join(' ')).join('\n'), /no_operator_account/);
  });

  it('DO-08 home below $ 12.000 is refused with pickup copy; $ 12.000 proceeds', async () => {
    __resetOperatorPoolForTests();
    __setOperatorAvailableForTests(null);
    __setConfigForTests({
      checkout: { dia: { mode: 'operator' }, caps: { dia: CAPS, coto: CAPS } },
    });
    const before = (await checkoutStore().listByBuyer(BUYER)).length;
    const low = await ask({
      cart: diaCart(1_199_999),
      location: { postalCode: '1425' },
      fulfillment: 'home',
    });
    assert.equal(low.status, 400);
    const lowBody = await low.json();
    assert.equal(lowBody.error, 'El envío a domicilio arranca en $ 12.000. Podés sumar productos o retirar en una sucursal.');
    assert.match(lowBody.error, /retirar/);
    assert.equal((await checkoutStore().listByBuyer(BUYER)).length, before);
    const ok = await ask({
      cart: diaCart(1_200_000),
      location: { postalCode: '1425' },
      fulfillment: 'home',
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(typeof body.orderId, 'string');
    const stored = await checkoutStore().listByBuyer(BUYER);
    assert.equal(stored.length, before + 1);
    assert.equal(stored[stored.length - 1]?.fulfillmentMode?.mode, 'operator');
  });

  it('DO-09 pickup of $ 1.000 proceeds at both chains; Coto home still has the $ 30.000 rule', async () => {
    __resetOperatorPoolForTests();
    __setOperatorAvailableForTests(null);
    __setConfigForTests({
      checkout: {
        dia: { mode: 'operator' },
        coto: { mode: 'operator' },
        caps: { dia: CAPS, coto: CAPS },
      },
    });
    __setCotoAdmitForTests({ flags: async () => true });
    const { __setCotoRealTurnReaderForTests, postCotoRealQuote } = await import('../checkout/coto-real-http.ts');
    __setCotoRealTurnReaderForTests(async () => undefined);
    const before = (await checkoutStore().listByBuyer(BUYER)).length;
    const dia = await ask({
      cart: diaCart(100_000),
      location: { postalCode: '1425' },
      fulfillment: 'pickup',
    });
    assert.equal(dia.status, 200);
    const diaBody = await dia.json();
    assert.equal(typeof diaBody.orderId, 'string');
    const coto = await postCotoRealQuote(BUYER, cotoCart('pickup-1000'), {
      postalCode: '1425',
      city: 'CABA',
      fulfillment: 'pickup',
    });
    assert.equal(coto.status, 200);
    const home = await postCotoRealQuote(BUYER, cotoCart('home-low'), {
      postalCode: '1425',
      city: 'CABA',
      street: 'Lavalle',
      number: '10',
      fulfillment: 'home',
    });
    assert.equal(home.status, 400);
    const homeBody = await home.json();
    assert.equal(homeBody.error, 'El envío a domicilio arranca en $ 30.000. Podés sumar productos o retirar en una sucursal.');
    const stored = await checkoutStore().listByBuyer(BUYER);
    assert.equal(stored.length, before + 2);
  });

  it('HM-07 absent Día floor refuses home below $ 12.000, then the cap, and pickup is not that error', async () => {
    __resetOperatorPoolForTests();
    __setOperatorAvailableForTests(null);
    __setConfigForTests({
      checkout: {
        dia: { mode: 'operator' },
        caps: { dia: { per_order_centavos: 0, daily_centavos: 0 }, coto: { per_order_centavos: 0, daily_centavos: 0 } },
      },
    });
    const sentence = 'El envío a domicilio arranca en $ 12.000. Podés sumar productos o retirar en una sucursal.';
    const before = (await checkoutStore().listByBuyer(BUYER)).length;
    const below = await ask({ cart: diaCart(1_199_999), location: { postalCode: '1425' }, fulfillment: 'home' });
    assert.equal(below.status, 400);
    const belowBody = await below.json();
    assert.equal(belowBody.code, 'home_minimum');
    assert.equal(belowBody.error, sentence);
    assert.equal((await checkoutStore().listByBuyer(BUYER)).length, before);

    const at = await ask({ cart: diaCart(1_200_000), location: { postalCode: '1425' }, fulfillment: 'home' });
    assert.equal(at.status, 400);
    const atBody = await at.json();
    assert.equal(atBody.error, 'Día no está tomando pedidos ahora.');
    assert.notEqual(atBody.code, 'home_minimum');
    assert.equal(atBody.error.includes('$ 12.000'), false);
    assert.equal((await checkoutStore().listByBuyer(BUYER)).length, before);

    const pickup = await ask({ cart: diaCart(1), location: { postalCode: '1425' }, fulfillment: 'pickup' });
    const pickupBody = await pickup.json();
    assert.notEqual(pickupBody.code, 'home_minimum');
    assert.notEqual(pickupBody.error, sentence);
  });

  it('HM-08 a Día floor of 500_000 refuses the centavo below it', async () => {
    __resetOperatorPoolForTests();
    __setOperatorAvailableForTests(null);
    __setConfigForTests({
      checkout: {
        dia: { mode: 'operator', home_minimum_centavos: 500_000 },
        caps: { dia: CAPS, coto: CAPS },
      },
    });
    const below = await ask({ cart: diaCart(499_999), location: { postalCode: '1425' }, fulfillment: 'home' });
    assert.equal(below.status, 400);
    const belowBody = await below.json();
    assert.equal(belowBody.code, 'home_minimum');
    assert.match(belowBody.error, /\$ 5\.000/);
    assert.equal(String(belowBody.error).includes('$ 5.000,50'), false);

    const at = await ask({ cart: diaCart(500_000), location: { postalCode: '1425' }, fulfillment: 'home' });
    assert.equal(at.status, 200);
    const atBody = await at.json();
    assert.notEqual(atBody.code, 'home_minimum');
    assert.equal(typeof atBody.orderId, 'string');
  });
});
