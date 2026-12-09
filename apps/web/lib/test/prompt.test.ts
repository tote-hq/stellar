import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { changuitoPrompt, payBanner, stateBanner } from '../agent/prompt.ts';

describe('Coto-only prompt', () => {
  it('drops the cannot-be-paid line and keeps the Coto-only rule in both languages', () => {
    for (const lang of ['es', 'en'] as const) {
      const prompt = changuitoPrompt(lang);
      assert.equal(/cannot be paid/i.test(prompt), false, lang);
      assert.match(prompt, /order coto/);
      assert.match(prompt, /talk only about Coto/);
      assert.match(prompt, /cart unknown/);
    }
    assert.equal(
      stateBanner({ retailer: 'dia', postalCode: '1425', cartUnknown: true }),
      '[session: dia, CP 1425, cart unknown]',
    );
    assert.equal(
      stateBanner({ retailer: 'coto', postalCode: '1425', order: 'coto', cartLines: 2, cartTotal: '$10' }),
      '[session: coto, CP 1425, order coto, cart 2 line(s), $10]',
    );
    assert.equal(
      stateBanner({ retailer: 'coto', postalCode: '1425', order: 'coto', pay: 'button' }),
      '[session: coto, CP 1425, order coto, cart empty, pay button]',
    );
    assert.equal(
      stateBanner({ retailer: 'coto', postalCode: '1425', order: 'coto', pay: 'gate' }),
      '[session: coto, CP 1425, order coto, cart empty, pay gate]',
    );
    assert.equal(
      payBanner({
        order: 'coto',
        retailer: 'coto',
        cotoPay: true,
        lines: [{ available: true, quantity: 1 }],
        totalCentavos: 100,
      }),
      'button',
    );
    assert.equal(
      payBanner({
        order: 'coto',
        retailer: 'coto',
        cotoPay: true,
        dualCheckout: true,
        lines: [{ available: true, quantity: 1 }],
        totalCentavos: 100,
      }),
      'gate',
    );
    assert.equal(payBanner({ order: 'dia', retailer: 'dia', cotoPay: true }), undefined);
    for (const lang of ['es', 'en'] as const) {
      const prompt = changuitoPrompt(lang);
      assert.match(prompt, /pay button/);
      assert.match(prompt, /pay gate/);
      assert.match(prompt, /Name the "Pagar" button only when the banner says pay button/);
      assert.match(prompt, /Any text before a tool call is at most/);
      assert.match(prompt, /one short line, in the shopper's language, saying what is being searched/);
      assert.match(prompt, /Armar carrito/);
      assert.doesNotMatch(prompt, /from the "Pagar" button/);
    }
  });

  it('tells a build-cart turn not to search again or draw a product grid', () => {
    for (const lang of ['es', 'en'] as const) {
      const prompt = changuitoPrompt(lang);
      assert.match(prompt, /Do not search for alternatives and do not call render_products/);
      assert.match(prompt, /A build-cart turn is the\s+exception: do not call render_products/);
      assert.match(prompt, /"Quiero seguir en Día\." or "Quiero seguir en Coto\." — call choose_retailer/);
      assert.match(prompt, /Do not call add_to_cart\. Later searches/);
    }
  });
});

describe('no claimed action before a tool result', () => {
  for (const name of ['es', 'en'] as const) {
    const prompt = changuitoPrompt(name);
    it(`${name}: never announces an add or a price before the result`, () => {
      assert.match(prompt, /never say that something was added, removed or changed/);
    });
    it(`${name}: reports what did not happen when a tool fails`, () => {
      assert.match(prompt, /Never describe the\s+attempted action as done/);
    });
    it(`${name}: asks the chain for "the cheapest" and does not add`, () => {
      assert.match(prompt, /"the cheapest" before a chain is chosen: ask Día or Coto[\s\S]*?Do not call add_to_cart\./);
    });
  }
});

describe('each prompt rule is stated once', () => {
  for (const lang of ['es', 'en'] as const) {
    const prompt = changuitoPrompt(lang);
    const count = (re: RegExp) => (prompt.match(re) ?? []).length;

    it(`${lang}: the Armar Coto ask and the chainless Armar ask appear once`, () => {
      assert.equal(count(/Armá el carrito de Coto/g), 1);
      assert.equal(count(/Build the cart from what we discussed/g), 1);
    });

    it(`${lang}: the pick rule is written at most twice`, () => {
      assert.ok(count(/pickDia or pickCoto/g) <= 2);
    });

    it(`${lang}: speaks of the shopper, not "she"`, () => {
      assert.equal(/\bshe\b/i.test(prompt), false);
    });

    it(`${lang}: one sentence for Jumbo, Disco and Carrefour`, () => {
      assert.match(prompt, /Do not suggest Jumbo, Disco or Carrefour\. If the shopper names one,\s+call set_location with it/);
      assert.equal(/Do not offer Jumbo/.test(prompt), false);
    });

    it(`${lang}: render_products is not asked for while both chains are open`, () => {
      assert.match(prompt, /While both chains are open, or whenever a\s+result has a \[search_compare: line, the server draws the card: do not call\s+it\./);
    });

    it(`${lang}: keeps the rules that guard money and the cart`, () => {
      for (const re of [/never pick the cheaper one/, /replace_cart/, /render_missing/, /cart unknown/, /pay gate/, /talk only about Coto/]) {
        assert.match(prompt, re);
      }
      assert.equal(count(/Lo siento, pero no puedo ayudarte con temas diferentes/g) + count(/Sorry, but I can't help you with topics other/g) >= 1, true);
    });

    it(`${lang}: is shorter than before the cleanup`, () => {
      // 12267 (es) and 12347 (en) characters before tote-hq/changuito-tasks#255.
      assert.ok(prompt.length < (lang === 'es' ? 12267 : 12347), String(prompt.length));
    });
  }
});

describe('asking the chain names both (#257)', () => {
  for (const lang of ['es', 'en'] as const) {
    it(`${lang}: names both Día and Coto when asking`, () => {
      assert.match(changuitoPrompt(lang), /When you ask which chain, name both Día and\s+Coto\. Never offer only one chain\./);
    });
  }
});
