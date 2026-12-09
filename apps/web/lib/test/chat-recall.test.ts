import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lastShown, recallPair, shownProducts } from '../chat-recall.ts';

describe('shown products', () => {
  it('keeps a name and a sku and drops a price', () => {
    assert.deepEqual(
      shownProducts([
        { skuId: '272382', name: 'Arroz Día 1kg', price: 1800 },
        { skuId: 'not a sku', name: 'Nope' },
        { skuId: '99', name: '   ' },
      ]),
      [{ skuId: '272382', name: 'Arroz Día 1kg' }],
    );
  });

  it('uses the last grid on screen', () => {
    assert.deepEqual(
      lastShown([
        { kind: 'products', items: [{ skuId: '1', name: 'Primero' }] },
        { kind: 'say' },
        { kind: 'products', items: [{ skuId: '2', name: 'Segundo' }] },
      ]),
      [{ skuId: '2', name: 'Segundo' }],
    );
  });
});

describe('recallPair', () => {
  it('tells the model the postal code and the products were already given', () => {
    const pair = recallPair({
      prior: ['1181'],
      shown: [{ skuId: '272382', name: 'Arroz' }],
    });
    assert.equal(pair?.user, '1181');
    assert.match(pair?.assistant ?? '', /set_location/);
    assert.match(pair?.assistant ?? '', /add_to_cart/);
    assert.match(pair?.assistant ?? '', /Arroz \(sku 272382\)/);
    assert.equal(recallPair({ prior: [], shown: [] }), null);
  });
});

describe('the Día and Coto card on screen', () => {
  const card = (over: Record<string, unknown> = {}) => ({
    kind: 'search_compare',
    status: 'ok',
    dia: [{ id: 'd1', name: 'Leche Día', available: true }],
    coto: [{ id: 'c1', name: 'Leche Coto', available: true }],
    ...over,
  });

  it('sends both chains of a finished card, each with its store', () => {
    assert.deepEqual(lastShown([card()]), [
      { skuId: 'd1', name: 'Leche Día', chain: 'dia' },
      { skuId: 'c1', name: 'Leche Coto', chain: 'coto' },
    ]);
  });

  it('skips a pending card', () => {
    assert.deepEqual(lastShown([card({ status: 'pending' })]), []);
  });

  it('skips an item that is not available', () => {
    assert.deepEqual(
      lastShown([card({ dia: [{ id: 'd1', name: 'Leche Día', available: false }] })]),
      [{ skuId: 'c1', name: 'Leche Coto', chain: 'coto' }],
    );
  });

  it('sends only the chains the card shows', () => {
    assert.deepEqual(lastShown([card({ chains: ['coto'] })]), [
      { skuId: 'c1', name: 'Leche Coto', chain: 'coto' },
    ]);
  });

  it('sends every card of a basket once', () => {
    const second = card({
      dia: [{ id: 'd2', name: 'Arroz Día', available: true }],
      coto: [{ id: 'c1', name: 'Leche Coto', available: true }],
    });
    assert.deepEqual(lastShown([card(), second]), [
      { skuId: 'd1', name: 'Leche Día', chain: 'dia' },
      { skuId: 'c1', name: 'Leche Coto', chain: 'coto' },
      { skuId: 'd2', name: 'Arroz Día', chain: 'dia' },
    ]);
  });

  it('keeps the grid too, at most 8 in all, dropping the oldest card items first', () => {
    const cards = Array.from({ length: 4 }, (_, i) =>
      card({
        dia: [{ id: `d${i}`, name: `Día ${i}`, available: true }],
        coto: [{ id: `c${i}`, name: `Coto ${i}`, available: true }],
      }),
    );
    const grid = { kind: 'products', items: [{ skuId: 'g1', name: 'Grilla' }] };
    const shown = lastShown([...cards, grid]);
    assert.equal(shown.length, 8);
    assert.deepEqual(
      shown.map((p) => p.skuId),
      ['c0', 'd1', 'c1', 'd2', 'c2', 'd3', 'c3', 'g1'],
    );
  });

  it('keeps a known chain and drops any other, never a price', () => {
    assert.deepEqual(
      shownProducts([
        { skuId: 'c1', name: 'Leche', chain: 'coto', shelfCentavos: 247400 },
        { skuId: 'j1', name: 'Arroz', chain: 'jumbo' },
      ]),
      [
        { skuId: 'c1', name: 'Leche', chain: 'coto' },
        { skuId: 'j1', name: 'Arroz' },
      ],
    );
  });

  it('tells the model which store each product is from', () => {
    const pair = recallPair({ prior: [], shown: [{ skuId: 'c1', name: 'Leche', chain: 'coto' }] });
    assert.match(pair?.assistant ?? '', /Leche \(sku c1, coto\)/);
    assert.match(pair?.assistant ?? '', /only that store's products with add_to_cart/);
    const plain = recallPair({ prior: [], shown: [{ skuId: '272382', name: 'Arroz' }] });
    assert.doesNotMatch(plain?.assistant ?? '', /comparison/);
  });

  it('accepts a Coto id shaped like the Coto fixtures', () => {
    assert.deepEqual(shownProducts([{ skuId: 'sku-900001', name: 'Leche', chain: 'coto' }]), [
      { skuId: 'sku-900001', name: 'Leche', chain: 'coto' },
    ]);
  });
});
