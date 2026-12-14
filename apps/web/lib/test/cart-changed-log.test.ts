import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it, mock } from 'node:test';

import { createSessionState, type SessionState } from '@changuito/mcp/session';
import type { Cart } from '@changuito/mcp/types';

import { __setConfigForTests } from '../config.ts';
import type { Session } from '../mcp/session.ts';
import { emptyCache } from '../agent/render-tools.ts';
import type { HopResult } from '../agent/providers/types.ts';

delete process.env.OPENAI_API_KEY;

const SESSION = '00000000-0000-4000-8000-000000000278';
const world: { script: HopResult[]; state: SessionState; quantity: number } = {
  script: [],
  state: createSessionState(),
  quantity: 1,
};

function cotoCart(quantity: number): Cart {
  const total = { centavos: 247400 * quantity, display: '$2.474' };
  return {
    retailer: 'coto',
    cartId: 'coto-log',
    lines: [{
      index: 0, skuId: 'coto-leche', name: 'Leche', quantity, sellerId: 'coto',
      unitPrice: { centavos: 247400, display: '$2.474' }, lineTotal: total, available: true,
    }],
    total,
    messages: [],
  };
}

mock.module(new URL('../mcp/bridge.ts', import.meta.url).href, {
  namedExports: {
    async callMcpTool(_client: unknown, use: { id: string; name: string }) {
      const block = { type: 'tool_result' as const, tool_use_id: use.id, content: 'ok' };
      if (use.name === 'add_to_cart') {
        world.state.setCotoLines([{ id: 'coto-leche', quantity: world.quantity }]);
        return { block, structured: { cart: cotoCart(world.quantity) } };
      }
      return { block };
    },
    async mcpToolsToAnthropic() {
      return [{ name: 'add_to_cart', description: 'add', input_schema: { type: 'object', properties: {} } }];
    },
  },
});

mock.module(new URL('../agent/providers/anthropic.ts', import.meta.url).href, {
  namedExports: {
    anthropicProvider() {
      return {
        kind: 'anthropic' as const,
        label: 'stub',
        async hop(): Promise<HopResult> {
          return world.script.shift() ?? { content: [{ type: 'text', text: 'Listo.' }], stopReason: 'end_turn' };
        },
      };
    },
  },
});

function session(): Session {
  return {
    id: SESSION, lastUsed: 0, queue: Promise.resolve(), issued: '',
    client: { getInstructions: () => '' }, state: world.state,
  } as unknown as Session;
}

function addHop(): HopResult {
  return {
    content: [{ type: 'tool_use', id: `add${Math.random()}`, name: 'add_to_cart', input: { items: [{ sku_id: 'coto-leche', quantity: 1 }] } }],
    stopReason: 'tool_use',
  };
}

describe('cart_changed log (#278)', { concurrency: false }, () => {
  const lines: string[] = [];

  before(async () => {
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests((line) => lines.push(line));
    world.state = createSessionState();
    world.state.setLocation({
      retailer: 'coto', country: 'AR', postalCode: '1425', sellers: [{ id: '1', name: 'Coto' }],
      salesChannel: '1', degraded: false,
    });
    world.state.chooseOrder('coto', { hasLines: false });
    __setConfigForTests({ chat_dual_compare: false });
  });

  after(async () => {
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests(null);
    __setConfigForTests(null);
  });

  const changed = () => lines.map((line) => JSON.parse(line)).filter((row) => row.event === 'cart_changed');

  it('a hop that changes the drawn cart logs cart_changed with sessionId and count', async () => {
    const { runTurn } = await import('../agent/loop.ts');
    const turn = { messages: [], cache: emptyCache() };
    world.script = [addHop()];
    await runTurn(session(), turn, 'agregá leche', () => undefined);
    const rows = changed();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, SESSION);
    assert.equal(rows[0].source, 'hop');
    assert.equal(rows[0].count, 1);
    assert.equal(rows[0].flow, 'chat');
    assert.equal(rows[0].sku, 'coto-leche');
    assert.equal(rows[0].quantity, 1);
  });

  it('an unchanged cart logs nothing', async () => {
    lines.length = 0;
    const { runTurn } = await import('../agent/loop.ts');
    const turn = { messages: [], cache: emptyCache() };
    world.script = [addHop()];
    await runTurn(session(), turn, 'agregá leche', () => undefined);
    lines.length = 0;
    world.script = [addHop()];
    await runTurn(session(), turn, 'agregá leche otra vez', () => undefined);
    assert.equal(changed().length, 0);
  });

  it('a card click that adds a line logs cart_changed with source click', async () => {
    lines.length = 0;
    const { logCartChanged } = await import('../obs/cart-log.ts');
    logCartChanged(SESSION, 'click', cotoCart(2), [{ skuId: 'coto-leche', quantity: 1 }]);
    const row = changed()[0];
    assert.equal(row.source, 'click');
    assert.equal(row.quantity, 2);
    const route = readFileSync(new URL('../../app/api/cart/add/route.ts', import.meta.url), 'utf8');
    assert.match(route, /logCartChanged\(parsed\.body\.sessionId, 'click', turn\.cache\.cart, linesBefore\)/);
  });

  it('the log carries sku and quantity, never price text or postal code', async () => {
    lines.length = 0;
    world.quantity = 3;
    const { runTurn } = await import('../agent/loop.ts');
    const turn = { messages: [], cache: emptyCache() };
    world.script = [addHop()];
    await runTurn(session(), turn, 'tres leches, estoy en 1425', () => undefined);
    const text = lines.filter((line) => line.includes('cart_changed')).join('\n');
    assert.match(text, /"sku":"coto-leche"/);
    assert.match(text, /"quantity":3/);
    for (const bad of ['$2.474', '247400', '742200', '1425', 'Leche']) assert.equal(text.includes(bad), false, bad);
  });
});
