import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { changuitoPrompt } from '../agent/prompt.ts';
import {
  CONNECTED_CHAINS,
  cotoLocationCall,
  nextConnectedChain,
  noCoverageNote,
} from '../agent/chain-coverage.ts';

const NOT_CONNECTED = /Jumbo|Disco|Carrefour/i;
const DEFLECTION = /place (an|the) order|placed|no hice el pedido|no realic[eé]|no se compra/i;

describe('connected chains', () => {
  it('are Día and Coto, and nothing else', () => {
    assert.deepEqual([...CONNECTED_CHAINS], ['dia', 'coto']);
  });
});

describe('a postal code Día does not cover', () => {
  it('continues with Coto when Coto is on', () => {
    assert.equal(nextConnectedChain({ current: 'dia', undeliverable: true, cotoEnabled: true }), 'coto');
  });

  it('has nowhere to continue when Coto is off, and never falls back to a VTEX chain', () => {
    assert.equal(nextConnectedChain({ current: 'dia', undeliverable: true, cotoEnabled: false }), undefined);
  });

  it('does not move a shopper Día does cover', () => {
    assert.equal(nextConnectedChain({ current: 'dia', undeliverable: false, cotoEnabled: true }), undefined);
  });

  it('only ever answers a connected chain', () => {
    for (const current of ['dia', 'coto', 'jumbo', 'disco', 'carrefour']) {
      for (const undeliverable of [true, false]) {
        for (const cotoEnabled of [true, false]) {
          const next = nextConnectedChain({ current, undeliverable, cotoEnabled });
          assert.ok(next === undefined || next === 'dia' || next === 'coto', `${current} → ${String(next)}`);
        }
      }
    }
  });

  it('tells the model to continue with Coto through choose_retailer and names no other chain', () => {
    const note = noCoverageNote({ chain: 'dia', postalCode: '1451', next: 'coto' });
    assert.match(note, /1451/);
    assert.match(note, /choose_retailer/);
    assert.match(note, /coto/i);
    assert.doesNotMatch(note, NOT_CONNECTED);
    assert.doesNotMatch(note, DEFLECTION);
  });

  it('names no other chain when there is nowhere to continue', () => {
    const note = noCoverageNote({ chain: 'dia', postalCode: '1451', next: undefined });
    assert.match(note, /1451/);
    assert.doesNotMatch(note, NOT_CONNECTED);
    assert.doesNotMatch(note, /choose_retailer/);
    assert.doesNotMatch(note, DEFLECTION);
  });
});

describe('set_location for Coto', () => {
  const use = { id: 'toolu_loc', name: 'set_location', input: { retailer: 'coto', postal_code: '1451' } };

  it('is answered before the MCP server, with no trail row and no error', () => {
    const shortcut = cotoLocationCall(use);
    assert.ok(shortcut, 'set_location(coto) must not reach the server, whose enum rejects coto');
    assert.equal(shortcut.traced, false, 'no "Ubicando la sucursal" row for a call the server cannot accept');
    assert.equal(shortcut.result.type, 'tool_result');
    assert.equal(shortcut.result.tool_use_id, 'toolu_loc');
    assert.notEqual(shortcut.result.is_error, true);
    const content = typeof shortcut.result.content === 'string' ? shortcut.result.content : JSON.stringify(shortcut.result.content);
    assert.match(content, /choose_retailer/);
    assert.doesNotMatch(content, /MCP error|Invalid enum value/);
  });

  it('leaves every other call alone', () => {
    assert.equal(cotoLocationCall({ ...use, input: { retailer: 'dia', postal_code: '1451' } }), undefined);
    assert.equal(cotoLocationCall({ id: 'toolu_choose', name: 'choose_retailer', input: { retailer: 'coto' } }), undefined);
    assert.equal(cotoLocationCall({ id: 'toolu_add', name: 'add_to_cart', input: { items: [] } }), undefined);
  });
});

describe('the prompt on a chain with no coverage', () => {
  it('continues with Coto, offers no other chain and does not deflect, in both languages', () => {
    for (const lang of ['es', 'en'] as const) {
      const prompt = changuitoPrompt(lang);
      assert.doesNotMatch(prompt, /Search four supermarkets/, lang);
      assert.match(prompt, /Día has no coverage/, lang);
      assert.match(prompt, /continue with Coto/i, lang);
      // tote-hq/changuito-tasks#255: one sentence replaced "Do not offer Jumbo, Disco, or Carrefour".
      assert.match(prompt, /Do not suggest Jumbo, Disco or Carrefour/, lang);
      assert.match(prompt, /Do not call set_location for Coto/, lang);
      assert.match(prompt, /do not say you did not place an order/i, lang);
    }
  });
});
