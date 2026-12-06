import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pickCriptoCompra, quoteRate } from '../checkout/rate.ts';
import { pickSla, shippingFrom } from '../checkout/shipping.ts';

// The dólar cripto object dolarapi returns from /v1/dolares/cripto.
const CRIPTO = {
  moneda: 'USD',
  casa: 'cripto',
  nombre: 'Cripto',
  compra: 1735.79,
  venta: 1744.69,
  fechaActualizacion: '2026-12-04T21:00:00.000Z',
};

describe('the quote rate', () => {
  it('is the cripto compra', () => {
    assert.equal(pickCriptoCompra(CRIPTO), 1735.79);
  });

  it('refuses another shape, another casa, or an absurd number', () => {
    assert.equal(pickCriptoCompra({ ...CRIPTO, casa: 'blue' }), undefined);
    assert.equal(pickCriptoCompra({ ...CRIPTO, moneda: 'ARS' }), undefined);
    assert.equal(pickCriptoCompra({ ...CRIPTO, compra: 1 }), undefined);
    assert.equal(pickCriptoCompra([{ exchange: 'belo', criptomonedaBase: 'USDC', compra: 1584 }]), undefined);
    assert.equal(pickCriptoCompra({ error: 'nope' }), undefined);
  });

  it('does not fall back to another source when the feed is down', async () => {
    const down = (async () => new Response('', { status: 502 })) as typeof fetch;
    await assert.rejects(quoteRate({ fetchImpl: down, now: 1 }));
  });

  it('honours ARS_PER_USD as an explicit override', async () => {
    const r = await quoteRate({ override: 1500 });
    assert.equal(r.arsPerUsd, 1500);
    assert.equal(r.source, 'ARS_PER_USD');
  });
});

describe('the envío quote', () => {
  const windowed = {
    id: 'Envío a Domicilio',
    deliveryChannel: 'delivery',
    price: 499900,
    availableDeliveryWindows: [
      { startDateUtc: '2026-10-14T12:00:00+00:00', price: 0 },
      { startDateUtc: '2026-10-13T12:00:00+00:00', price: 0 },
    ],
  };

  it('picks the earliest window, the cheapest unscheduled delivery, and never store pickup', () => {
    const pick = pickSla([windowed, { id: 'Express', deliveryChannel: 'delivery', price: 100 }]);
    assert.equal(pick?.sla.id, 'Envío a Domicilio');
    assert.equal(pickSla([{ id: 'Retiro', deliveryChannel: 'pickup-in-point', price: 0 }]), undefined);
    const fallback = pickSla([
      { id: 'A', price: 900 },
      { id: 'B', price: 500 },
    ]);
    assert.equal(fallback?.sla.id, 'B');
  });

  it('sums every item, and fails when one cannot be delivered', () => {
    assert.deepEqual(shippingFrom([{ itemIndex: 0, slas: [windowed] }]), { centavos: 499900, sla: 'Envío a Domicilio' });
    assert.equal(shippingFrom([{ itemIndex: 0, slas: [windowed] }, { itemIndex: 1, slas: [] }]), undefined);
  });
});
