import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { getAdapter, RETAILER_IDS } from '../adapters/registry.js';
import { createSupermercadoServer } from '../server.js';
import { createSessionState } from '../session.js';

/** A real client, so these assertions are about the protocol and not the object. */
async function connected() {
  const state = createSessionState();
  state.setCity('Recoleta');
  const server = createSupermercadoServer({ session: state });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' }, { capabilities: {} });
  await Promise.all([client.connect(ct), server.connect(st)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
    return { text, isError: res.isError === true };
  };
  return { client, state, call, close: async () => { await client.close(); await server.close(); } };
}

describe('Coto has no location adapter', () => {
  it('getAdapter("coto") throws the not-supported error', () => {
    assert.throws(() => getAdapter('coto'), /^Error: Retailer "coto" is not supported yet\. Coto is not a VTEX store/);
  });

  it('coto is not a set_location retailer', async () => {
    assert.equal((RETAILER_IDS as readonly string[]).includes('coto'), false);
    assert.equal((RETAILER_IDS as readonly string[]).includes('dia'), true);
    const c = await connected();
    const { tools } = await c.client.listTools();
    const tool = tools.find((t) => t.name === 'set_location');
    const retailer = (tool?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)?.retailer;
    assert.ok(retailer?.enum?.includes('dia'));
    assert.equal(retailer?.enum?.includes('coto'), false);
    await c.close();
  });

  it('set_location(coto) fails input validation before the handler runs, and sets nothing', async () => {
    const c = await connected();
    const t = Date.now();
    const r = await c.call('set_location', { retailer: 'coto', postal_code: '1451' });
    assert.equal(r.isError, true);
    assert.match(r.text, /^MCP error -32602: Input validation error: Invalid arguments for tool set_location/);
    assert.match(r.text, /received 'coto'/);
    assert.ok(Date.now() - t < 1_000, 'no store was called');
    assert.equal(c.state.getLocation(), undefined);
    await c.close();
  });
});

describe('a Coto order needs no location', () => {
  it('choose_retailer(coto) records the chain with no set_location', async () => {
    const c = await connected();
    const r = await c.call('choose_retailer', { retailer: 'coto' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /^Order set to coto\./);
    assert.equal(c.state.getOrder(), 'coto');
    assert.equal(c.state.getLocation(), undefined);
    await c.close();
  });

  it('view_cart and get_cart_link answer from the Coto basket, not a store location', async () => {
    const c = await connected();
    await c.call('choose_retailer', { retailer: 'coto' });
    const view = await c.call('view_cart', {});
    assert.equal(view.isError, false, view.text);
    assert.equal(view.text, 'Cart is empty.');
    const link = await c.call('get_cart_link', {});
    assert.equal(link.isError, false, link.text);
    assert.match(link.text, /^Cart is empty/);
    assert.doesNotMatch(link.text, /No location set/);
    await c.close();
  });
});
