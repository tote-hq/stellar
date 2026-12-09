import assert from 'node:assert/strict';
import { after, describe, it, mock } from 'node:test';

import { createSessionState, type SessionState } from '@changuito/mcp/session';
import type { Cart, Product } from '@changuito/mcp/types';

import { __setConfigForTests } from '../config.ts';
import { buildCartMessage } from '../retailer-choice.ts';
import type { Session } from '../mcp/session.ts';
import { emptyCache, type RenderCache } from '../agent/render-tools.ts';
import type { HopResult } from '../agent/providers/types.ts';

delete process.env.OPENAI_API_KEY;

const COTO_ID = 'coto-leche';
const DIA_ID = 'dia-leche';
const PICK_NAME = 'leche con proteína La Serenísima';
const CHAINLESS = 'Armá el carrito con lo que charlamos y mostrame el pedido listo para pagar.';

interface RecordedCall {
  name: string;
  input: unknown;
  hop: number;
}

const world: {
  hops: number;
  calls: RecordedCall[];
  script: HopResult[];
  state: SessionState;
} = {
  hops: 0,
  calls: [],
  script: [],
  state: createSessionState(),
};

function toolBlock(id: string, content: string, isError = false) {
  return {
    block: {
      type: 'tool_result' as const,
      tool_use_id: id,
      content,
      ...(isError ? { is_error: true } : {}),
    },
  };
}

function cotoCart(skuId: string): Cart {
  return {
    retailer: 'coto',
    cartId: 'coto-armar',
    lines: [
      {
        index: 0,
        skuId,
        name: PICK_NAME,
        quantity: 1,
        sellerId: 'coto',
        unitPrice: { centavos: 247400, display: '$2.474' },
        lineTotal: { centavos: 247400, display: '$2.474' },
        available: true,
      },
    ],
    total: { centavos: 247400, display: '$2.474' },
    messages: [],
  };
}

mock.module(new URL('../mcp/bridge.ts', import.meta.url).href, {
  namedExports: {
    async callMcpTool(_client: unknown, use: { id: string; name: string; input: unknown }) {
      world.calls.push({ name: use.name, input: use.input, hop: world.hops });
      if (use.name === 'choose_retailer') {
        const retailer = (use.input as { retailer?: unknown } | null)?.retailer;
        if (retailer !== 'dia' && retailer !== 'coto') return toolBlock(use.id, 'bad retailer', true);
        const hasLines = world.state.getOrder() === 'coto' && world.state.cotoLines().length > 0;
        const result = world.state.chooseOrder(retailer, { hasLines });
        if (result === 'needs_replace') return toolBlock(use.id, 'needs replace', true);
        return toolBlock(use.id, `Order set to ${retailer}.`);
      }
      if (use.name === 'add_to_cart') {
        const order = world.state.getOrder();
        if (order !== 'coto' && order !== 'dia') return toolBlock(use.id, 'no order', true);
        const items = (use.input as { items?: Array<{ sku_id?: string; quantity?: number }> } | null)?.items ?? [];
        const skuId = typeof items[0]?.sku_id === 'string' ? items[0].sku_id : 'missing';
        if (order === 'coto') {
          world.state.setCotoLines(items.flatMap((item) => (
            typeof item.sku_id === 'string' ? [{ id: item.sku_id, quantity: item.quantity || 1 }] : []
          )));
          return { ...toolBlock(use.id, 'added'), structured: { cart: cotoCart(skuId) } };
        }
        return toolBlock(use.id, 'dia add', true);
      }
      return toolBlock(use.id, `unexpected ${use.name}`, true);
    },
    async mcpToolsToAnthropic() {
      return [
        { name: 'choose_retailer', description: 'choose', input_schema: { type: 'object', properties: {} } },
        { name: 'add_to_cart', description: 'add', input_schema: { type: 'object', properties: {} } },
        { name: 'search_products', description: 'search', input_schema: { type: 'object', properties: {} } },
      ];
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
          world.hops += 1;
          return world.script.shift() ?? {
            content: [{ type: 'text', text: 'Listo.' }],
            stopReason: 'end_turn',
          };
        },
      };
    },
  },
});

function use(id: string, name: string, input: unknown) {
  return { type: 'tool_use' as const, id, name, input };
}

function tools(content: HopResult['content']): HopResult {
  return { content, stopReason: 'tool_use' };
}

function addInput(skuId: string) {
  return { items: [{ sku_id: skuId, quantity: 1, seller_id: 'coto' }] };
}

function diaProduct(): Product {
  return {
    skuId: DIA_ID,
    productId: 'p-dia',
    name: PICK_NAME,
    brand: 'La Serenísima',
    sellerId: '1',
    price: { centavos: 247500, display: '$2.475' },
    available: true,
  };
}

function freshState(): SessionState {
  const state = createSessionState();
  state.setLocation({
    retailer: 'dia',
    country: 'AR',
    postalCode: '1181',
    sellers: [{ id: '1', name: 'Día' }],
    salesChannel: '1',
    degraded: false,
  });
  state.setCity('Balvanera');
  return state;
}

function comparisonCache(): RenderCache {
  const cache = emptyCache();
  cache.coto = {
    [COTO_ID]: {
      id: COTO_ID,
      name: PICK_NAME,
      shelfCentavos: 247400,
      available: true,
      brand: 'La Serenísima',
    },
  };
  cache.products.set(DIA_ID, diaProduct());
  return cache;
}

function session(): Session {
  return {
    id: '00000000-0000-4000-8000-000000000213',
    lastUsed: 0,
    queue: Promise.resolve(),
    issued: '',
    client: { getInstructions: () => '' },
    state: world.state,
  } as unknown as Session;
}

function toolResultText(messages: { content: unknown }[]): string {
  return JSON.stringify(messages);
}

function resultBlocks(messages: Array<{ role: string; content: unknown }>) {
  const blocks: Array<{ tool_use_id?: string; is_error?: boolean; content?: unknown }> = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && typeof block === 'object' && (block as { type?: string }).type === 'tool_result') {
        blocks.push(block as { tool_use_id?: string; is_error?: boolean; content?: unknown });
      }
    }
  }
  return blocks;
}

describe('Armar records the named chain', { concurrency: false }, () => {
  after(() => {
    __setConfigForTests(null);
  });

  function begin() {
    world.hops = 0;
    world.calls = [];
    world.script = [];
    world.state = freshState();
    __setConfigForTests({ chat_dual_compare: true });
  }

  it('Armar Coto with the order unset records Coto before the model and adds the pick', async () => {
    begin();
    world.script = [
      tools([use('add1', 'add_to_cart', addInput(COTO_ID))]),
    ];
    const { runTurn } = await import('../agent/loop.ts');
    const cache = comparisonCache();
    const turn = { messages: [], cache };
    await runTurn(session(), turn, buildCartMessage('coto'), () => undefined);

    const choose = world.calls.filter((call) => call.name === 'choose_retailer');
    assert.equal(choose.length, 1);
    assert.equal(choose[0]?.hop, 0);
    assert.deepEqual(choose[0]?.input, { retailer: 'coto' });
    assert.equal(world.state.getOrder(), 'coto');
    assert.equal(world.calls.some((call) => call.name === 'add_to_cart'), true);
    assert.equal(cache.cart?.retailer, 'coto');
    assert.equal(cache.cart?.lines.length, 1);
    assert.equal(cache.cart?.lines[0]?.skuId, COTO_ID);
    assert.equal(cache.cart?.lines[0]?.name, PICK_NAME);
    assert.equal(toolResultText(turn.messages).includes('Ask the shopper to pick Día or Coto'), false);
    assert.equal(cache.cotoRealDia !== undefined, true);
  });

  it('an add before a chain is chosen is refused and says to tell the shopper nothing was added', async () => {
    begin();
    world.script = [tools([use('add1', 'add_to_cart', addInput(COTO_ID))])];
    const { runTurn } = await import('../agent/loop.ts');
    const cache = comparisonCache();
    const turn = { messages: [], cache };
    await runTurn(session(), turn, 'Agregá el más barato de cada uno', () => undefined);

    assert.equal(world.calls.some((call) => call.name === 'add_to_cart'), false);
    const refused = resultBlocks(turn.messages).find((block) => block.tool_use_id === 'add1');
    assert.equal(refused?.is_error, true);
    assert.match(JSON.stringify(refused?.content), /Nothing was added\. Tell the shopper nothing was added yet\./);
  });

  it('a same-hop add_to_cart then choose_retailer pair is not refused', async () => {
    begin();
    world.script = [
      tools([
        use('add1', 'add_to_cart', addInput(COTO_ID)),
        use('ch1', 'choose_retailer', { retailer: 'coto' }),
      ]),
    ];
    const { runTurn } = await import('../agent/loop.ts');
    const cache = comparisonCache();
    const turn = { messages: [], cache };
    await runTurn(session(), turn, 'Quiero seguir en Coto.', () => undefined);

    const duringHop = world.calls.filter((call) => call.hop > 0).map((call) => call.name);
    assert.deepEqual(duringHop, ['choose_retailer', 'add_to_cart']);
    assert.equal(world.calls.some((call) => call.name === 'choose_retailer' && call.hop === 0), false);
    assert.equal(cache.cart?.lines.length, 1);
    assert.equal(cache.cart?.lines[0]?.skuId, COTO_ID);
    assert.equal(toolResultText(turn.messages).includes('Ask the shopper to pick Día or Coto'), false);
    const results = resultBlocks(turn.messages);
    assert.deepEqual(results.map((block) => block.tool_use_id), ['add1', 'ch1']);
    assert.equal(results.every((block) => block.is_error !== true), true);
  });

  it('Armar Coto with the order already Coto does not ask for the chain', async () => {
    begin();
    world.state.chooseOrder('coto');
    world.script = [
      tools([
        use('ch1', 'choose_retailer', { retailer: 'coto' }),
        use('add1', 'add_to_cart', addInput(COTO_ID)),
      ]),
    ];
    const { runTurn } = await import('../agent/loop.ts');
    const cache = comparisonCache();
    const turn = { messages: [], cache };
    await runTurn(session(), turn, buildCartMessage('coto'), () => undefined);

    assert.equal(world.calls.some((call) => call.name === 'choose_retailer'), false);
    const chooseResult = resultBlocks(turn.messages).find((block) => block.tool_use_id === 'ch1');
    assert.equal(chooseResult?.is_error, undefined);
    assert.match(String(chooseResult?.content), /Order is already Coto\. Add the picks\./);
    assert.equal(world.state.getOrder(), 'coto');
    assert.equal(cache.cart?.lines.length, 1);
    assert.equal(cache.cart?.lines[0]?.skuId, COTO_ID);
  });

  it('Armar Coto never adds the Día pick', async () => {
    begin();
    world.state.chooseOrder('coto');
    world.script = [
      tools([use('add1', 'add_to_cart', addInput(DIA_ID))]),
    ];
    const { runTurn } = await import('../agent/loop.ts');
    const cache = comparisonCache();
    const turn = { messages: [], cache };
    await runTurn(session(), turn, buildCartMessage('coto'), () => undefined);

    assert.equal(world.calls.some((call) => call.name === 'add_to_cart'), false);
    assert.equal(world.state.cotoLines().length, 0);
    assert.equal(cache.cart, undefined);
    const addResult = resultBlocks(turn.messages).find((block) => block.tool_use_id === 'add1');
    assert.equal(addResult?.is_error, true);
    assert.match(String(addResult?.content), /other supermarket/);
    assert.match(String(addResult?.content), new RegExp(DIA_ID));
  });

  it('the cheaper-chain rule holds', async () => {
    begin();
    world.script = [
      tools([use('ch1', 'choose_retailer', { retailer: 'dia' })]),
    ];
    const { runTurn } = await import('../agent/loop.ts');
    const cache = comparisonCache();
    const turn = { messages: [], cache };
    await runTurn(session(), turn, CHAINLESS, () => undefined);

    assert.equal(world.calls.some((call) => call.name === 'choose_retailer'), false);
    assert.equal(world.state.getOrder(), undefined);
    const chooseResult = resultBlocks(turn.messages).find((block) => block.tool_use_id === 'ch1');
    assert.equal(chooseResult?.is_error, true);
    assert.match(String(chooseResult?.content), /has not named that store/);
    assert.match(String(chooseResult?.content), /do not pick the cheaper chain/);
  });
});
