import assert from 'node:assert/strict';
import { after, describe, it, mock } from 'node:test';

delete process.env.DATABASE_URL;
process.env.ARS_PER_USD = '1000';

mock.module('@changuito/mcp/compare', {
  namedExports: {
    cotoPricer() {
      return { async getProduct() { return null; } };
    },
    async priceCotoCart(cartId: string, lines: { id: string; quantity: number }[]) {
      const unit = cartId === 'hm-below' ? 999_999 : cartId === 'hm-at' ? 1_000_000 : 247_400;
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

const ADDRESS = 'GBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYERBUYER';
const SID = '00000000-0000-4000-8000-0000000000bb';
const POSTAL = '1425';
const STREET = 'Calle Privada';
const NUMBER = '742';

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

function snapshotTurn() {
  return {
    messages: [],
    cache: {
      products: new Map(),
      cotoRealDia: {
        buyer: ADDRESS,
        pairs: [{ cotoId: 'coto-real', diaSkuId: 'd1', diaCentavos: 247500, confidence: 'ean' as const }],
      },
    },
  };
}

describe('coto-real quote gates', () => {
  const logs: unknown[][] = [];
  const original = console.warn;

  after(async () => {
    console.warn = original;
    const { __setCotoRealTurnReaderForTests } = await import('../checkout/coto-real-http.ts');
    const { __setCotoAdmitForTests } = await import('../checkout/coto-admit.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setCotoRealTurnReaderForTests(null);
    __setCotoAdmitForTests({ flags: null });
    __setAdminStoreForTests(null);
    const { __setConfigForTests } = await import('../config.ts');
    __setConfigForTests(null);
  });

  async function post(
    body: Record<string, unknown>,
    turn: ReturnType<typeof snapshotTurn> | undefined,
    opts?: { cart?: typeof cart; checkout?: Record<string, unknown> },
  ) {
    const { postCotoRealQuote, __setCotoRealTurnReaderForTests } = await import('../checkout/coto-real-http.ts');
    const { __setCotoAdmitForTests } = await import('../checkout/coto-admit.ts');
    const { __setConfigForTests } = await import('../config.ts');
    // Caps read 0 until a person sets them, and 0 refuses every operator quote.
    __setConfigForTests({
      checkout: opts?.checkout ?? {
        coto: { mode: 'operator' },
        caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
      },
    });
    __setCotoAdmitForTests({ flags: async () => true });
    __setCotoRealTurnReaderForTests(async () => turn as never);
    logs.length = 0;
    console.warn = (...args: unknown[]) => {
      logs.push(args);
    };
    return postCotoRealQuote(ADDRESS, opts?.cart ?? cart, { sessionId: SID, ...body });
  }

  function joined(): string {
    return logs.map((args) => args.map((part) => String(part)).join(' ')).join('\n');
  }

  function leaked(text: string): void {
    assert.equal(text.includes(POSTAL), false);
    assert.equal(text.includes(STREET), false);
    assert.equal(text.includes(NUMBER), false);
  }

  it('quote with caps at 0 returns 400 with the BLOCKED copy (#212)', async () => {
    const res = await post({ postalCode: POSTAL, fulfillment: 'pickup', city: 'CABA' }, snapshotTurn(), {
      checkout: { coto: { mode: 'operator' }, caps: { coto: { per_order_centavos: 0, daily_centavos: 0 } } },
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'Ese súper no se puede pagar desde acá.');
  });

  it('a coto_real_v1 quote locks for two hours', async () => {
    const res = await post({ postalCode: POSTAL, city: 'CABA', fulfillment: 'pickup' }, snapshotTurn());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.checkoutKind, 'coto_real_v1');
    assert.equal(body.timeoutSecs, 7200);
  });

  it('locks for 7200s at 30 minutes and 9000s at 60', async () => {
    const caps = { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } };
    const half = await post({ postalCode: POSTAL, city: 'CABA', fulfillment: 'pickup' }, snapshotTurn(), {
      checkout: { coto: { mode: 'operator', operator_wait_minutes: 30 }, caps },
    });
    assert.equal(half.status, 200);
    assert.equal((await half.json()).timeoutSecs, 7200);
    const hour = await post({ postalCode: POSTAL, city: 'CABA', fulfillment: 'pickup' }, snapshotTurn(), {
      checkout: { coto: { mode: 'operator', operator_wait_minutes: 60 }, caps },
    });
    assert.equal(hour.status, 200);
    assert.equal((await hour.json()).timeoutSecs, 9000);
  });

  it('quotes past a missing Día snapshot and does not ask to compare again', async () => {
    const res = await post({ postalCode: POSTAL, city: 'CABA', fulfillment: 'pickup' }, undefined);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.checkoutKind, 'coto_real_v1');
    assert.match(body.orderId, /^[0-9a-f]{64}$/);
    assert.equal(joined().includes('coto-pay gate=card'), false);
    assert.equal(JSON.stringify(body).includes('Volvé a comparar'), false);
    leaked(joined());
  });

  it('logs postal when the code is missing or invalid', async () => {
    const missing = await post({ city: 'CABA', street: STREET, number: NUMBER }, snapshotTurn());
    assert.equal(missing.status, 400);
    assert.deepEqual(logs, [['coto-pay gate=postal']]);
    leaked(joined());

    const invalid = await post({ postalCode: 'no-es-cp', city: 'CABA', street: STREET, number: NUMBER }, snapshotTurn());
    assert.equal(invalid.status, 400);
    assert.deepEqual(logs, [['coto-pay gate=postal']]);
    leaked(joined());
  });

  it('logs city without the postal code', async () => {
    const res = await post({ postalCode: POSTAL, street: STREET, number: NUMBER }, snapshotTurn());
    assert.equal(res.status, 400);
    assert.deepEqual(logs, [['coto-pay gate=city']]);
    leaked(joined());
  });

  it('logs street without the street or the number', async () => {
    const res = await post(
      { postalCode: POSTAL, city: 'CABA', fulfillment: 'home', street: STREET },
      snapshotTurn(),
    );
    assert.equal(res.status, 400);
    assert.deepEqual(logs, [['coto-pay gate=street']]);
    leaked(joined());
  });

  it('quotes without a shared card row and does not notify missing_card', async () => {
    const notes: string[] = [];
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const { MISSING_CARD_COPY } = await import('../checkout/coto-real.ts');
    __setAdminStoreForTests({
      async notifyOnce(kind: string) {
        notes.push(kind);
      },
    } as never);
    const res = await post({ postalCode: POSTAL, city: 'CABA', fulfillment: 'pickup' }, snapshotTurn());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.orderId, /^[0-9a-f]{64}$/);
    assert.equal(typeof body.amount, 'string');
    assert.ok(body.amount.length > 0);
    assert.equal(body.feeCentavos, 20);
    assert.equal(body.gapCentavos, 100);
    assert.equal(body.feeBasis, 'gap');
    const text = JSON.stringify(body);
    assert.equal(text.includes(MISSING_CARD_COPY), false);
    assert.equal(notes.includes('missing_card'), false);
    assert.equal(joined().includes('coto-pay gate=card'), false);
    leaked(joined());
  });

  it('HM-11 a configured Coto floor is checked before the cap', async () => {
    const { checkoutStore } = await import('../checkout/store.ts');
    const floor = {
      coto: { mode: 'operator', home_minimum_centavos: 1_000_000 },
      caps: { coto: { per_order_centavos: 100_000_000, daily_centavos: 100_000_000 } },
    };
    const home = { postalCode: POSTAL, city: 'CABA', fulfillment: 'home', street: STREET, number: NUMBER };
    const before = (await checkoutStore().listByBuyer(ADDRESS)).length;
    const below = await post(home, snapshotTurn(), { cart: { ...cart, cartId: 'hm-below' }, checkout: floor });
    assert.equal(below.status, 400);
    const belowBody = await below.json();
    assert.equal(belowBody.code, 'home_minimum');
    assert.match(belowBody.error, /\$ 10\.000/);
    assert.notEqual(belowBody.error, 'Ese súper no se puede pagar desde acá.');
    assert.equal((await checkoutStore().listByBuyer(ADDRESS)).length, before);

    const at = await post(home, snapshotTurn(), { cart: { ...cart, cartId: 'hm-at' }, checkout: floor });
    assert.equal(at.status, 200);
    const atBody = await at.json();
    assert.equal(atBody.homeMinimumCentavos, 1_000_000);
    assert.notEqual(atBody.code, 'home_minimum');

    const capped = await post(home, snapshotTurn(), {
      cart: { ...cart, cartId: 'hm-at' },
      checkout: {
        coto: { mode: 'operator', home_minimum_centavos: 1_000_000 },
        caps: { coto: { per_order_centavos: 999_999, daily_centavos: 100_000_000 } },
      },
    });
    assert.equal(capped.status, 400);
    const cappedBody = await capped.json();
    assert.equal(cappedBody.error, 'Ese súper no se puede pagar desde acá.');
    assert.notEqual(cappedBody.code, 'home_minimum');
    assert.equal(String(cappedBody.error).includes('$ 10.000'), false);
  });
});
