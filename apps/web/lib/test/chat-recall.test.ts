import assert from 'node:assert/strict';
import { describe, it, test } from 'node:test';

import { exchangesFrom, lastShown, recallPair, recentExchanges, shownProducts } from '../chat-recall.ts';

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

// ------------------------------------------------- exchanges (#254)

test('recentExchanges pairs each shopper line with the reply after it', () => {
  const got = recentExchanges([
    { kind: 'user', text: 'Necesito arroz y fideos' },
    { kind: 'say', text: 'Busco arroz.' },
    { kind: 'products' },
    { kind: 'say', text: 'Te muestro opciones.' },
    { kind: 'user', text: 'Sacá los fideos' },
    { kind: 'say', text: 'Listo, saqué los fideos.' },
  ]);
  assert.deepEqual(got, [
    { user: 'Necesito arroz y fideos', assistant: 'Busco arroz. Te muestro opciones.' },
    { user: 'Sacá los fideos', assistant: 'Listo, saqué los fideos.' },
  ]);
});

test('recentExchanges keeps the first exchange and the last seven', () => {
  const blocks = Array.from({ length: 10 }, (_, i) => [
    { kind: 'user', text: `m${i}` },
    { kind: 'say', text: `r${i}` },
  ]).flat();
  const got = recentExchanges(blocks);
  assert.equal(got.length, 8);
  assert.deepEqual(got.map((e) => e.user), ['m0', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']);
});

test('recentExchanges trims to 300 characters and strips control characters', () => {
  const [e] = recentExchanges([
    { kind: 'user', text: `a\u0000b\nc${'x'.repeat(400)}` },
    { kind: 'say', text: 'y'.repeat(400) },
  ]);
  assert.equal(e.user.startsWith('a b c'), true);
  assert.equal(e.user.length, 300);
  assert.equal(e.assistant.length, 300);
});

test('a shopper line with no reply yet has an empty assistant side', () => {
  assert.deepEqual(recentExchanges([{ kind: 'user', text: 'hola' }]), [{ user: 'hola', assistant: '' }]);
});

test('exchangesFrom drops junk and caps at eight', () => {
  const ok = Array.from({ length: 12 }, (_, i) => ({ user: `u${i}`, assistant: `a${i}`, price: 5 }));
  const got = exchangesFrom([null, 3, 'x', ['a'], { user: 1, assistant: 'a' }, { user: 'u', assistant: 2 }, ...ok]);
  assert.equal(got.length, 8);
  assert.deepEqual(got[0], { user: 'u0', assistant: 'a0' });
  assert.equal(got.every((e) => Object.keys(e).sort().join() === 'assistant,user'), true);
  assert.deepEqual(exchangesFrom('nope'), []);
});

test('recallPair with exchanges marks earlier requests as handled', () => {
  const pair = recallPair({
    prior: ['Necesito arroz y fideos', 'Sacá los fideos'],
    shown: [],
    exchanges: [
      { user: 'Necesito arroz y fideos', assistant: 'Te muestro opciones.' },
      { user: 'Sacá los fideos', assistant: 'Listo.' },
    ],
  });
  assert.ok(pair);
  assert.match(pair.user, /^Earlier in this chat:/);
  assert.equal((pair.user.match(/^Shopper: /gm) ?? []).length, 2);
  assert.equal((pair.user.match(/^You: /gm) ?? []).length, 2);
  assert.match(pair.assistant, /Do not redo an earlier request/);
});

test('recallPair without exchanges is unchanged', () => {
  const pair = recallPair({ prior: ['arroz', 'CP 1425'], shown: [{ skuId: '1', name: 'Arroz Gallo' }] });
  assert.deepEqual(pair, {
    user: 'arroz\nCP 1425',
    assistant: [
      'Those lines were already said in this chat. Do not greet again. Do not ask again for a supermarket or a postal code that is already in those lines or on the session banner. If the banner has no postal code and one of the lines has one, call set_location before searching.',
      'These products are already on the shopper screen. If they ask to build the cart, search each name again and add that product with add_to_cart, then get_cart_link. Do not say the conversation was empty.',
      '- Arroz Gallo (sku 1)',
    ].join('\n'),
  });
});
