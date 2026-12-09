import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { PAGE_SIZE, parsePageQuery } from '../admin/desk.ts';
import { withBuyers } from '../admin/notes.ts';
import { checkoutStore } from '../checkout/store.ts';

const SENTENCE = 'Hay que firmar el pedido.';
const ORDER_A = '3774c025db373842af59288fd34b0f042a06351993145e40e8c10aee076e4677';
const ORDER_B = 'ab'.repeat(32);

describe('admin Pedidos rows', () => {
  it('looks up every buyer in one batch and skips a note with no order', async () => {
    const calls: string[][] = [];
    const notes = await withBuyers(
      [
        { id: '1', orderId: ORDER_A, body: SENTENCE },
        { id: '2', orderId: ORDER_B, body: SENTENCE },
        { id: '3', orderId: ORDER_A, body: SENTENCE },
        { id: '4', orderId: null, body: SENTENCE },
      ],
      async (ids) => {
        calls.push(ids);
        return new Map([
          [ORDER_A, 'Ana'],
          [ORDER_B, 'Luis'],
        ]);
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.slice().sort(), [ORDER_A, ORDER_B].sort());
    assert.equal(notes[0]?.buyer, 'Ana');
    assert.equal(notes[1]?.buyer, 'Luis');
    assert.equal(notes[2]?.buyer, 'Ana');
    assert.equal(notes[3]?.buyer, null);
  });

  it('makes no lookup for a page with no orders', async () => {
    let called = false;
    const notes = await withBuyers([{ id: '9', orderId: null, body: SENTENCE }], async () => {
      called = true;
      return new Map();
    });
    assert.equal(called, false);
    assert.equal(notes[0]?.buyer, null);
  });

  it('leaves every buyer null when the batch is missing an order or throws', async () => {
    const missing = await withBuyers([{ id: '5', orderId: ORDER_A, body: SENTENCE }], async () => new Map());
    assert.equal(missing[0]?.buyer, null);
    const thrown = await withBuyers(
      [
        { id: '6', orderId: ORDER_A, body: SENTENCE },
        { id: '7', orderId: ORDER_B, body: SENTENCE },
      ],
      async () => {
        throw new Error('db');
      },
    );
    assert.equal(thrown.length, 2);
    assert.equal(thrown[0]?.buyer, null);
    assert.equal(thrown[1]?.buyer, null);
  });

  it('answers buyersOf from the memory store, null for an unknown order', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const store = checkoutStore();
      await store.set({ orderId: ORDER_A, buyer: 'GABCWXYZ' } as never);
      assert.equal((await store.buyersOf([])).size, 0);
      const found = await store.buyersOf([ORDER_A, ORDER_B, ORDER_A]);
      assert.equal(found.size, 2);
      assert.equal(found.get(ORDER_A), 'GABCWXYZ');
      assert.equal(found.get(ORDER_B), null);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  it('pages five rows at a time and only trusts a uuid cursor', () => {
    assert.equal(PAGE_SIZE, 5);
    const base = 'https://admin.changuito.me/api/admin/notifications';
    assert.deepEqual(parsePageQuery(base), { filter: 'open', before: null });
    assert.deepEqual(parsePageQuery(`${base}?filter=all`), { filter: 'all', before: null });
    assert.deepEqual(parsePageQuery(`${base}?filter=nope`), { filter: 'open', before: null });
    assert.equal(parsePageQuery(`${base}?before=${encodeURIComponent("' or 1=1")}`).before, null);
    assert.equal(parsePageQuery(`${base}?before=abc`).before, null);
    const id = '0b3f6c1e-8a2d-4c5e-9f10-1234567890ab';
    assert.equal(parsePageQuery(`${base}?filter=all&before=${id}`).before, id);
  });

  it('serves one page through the batch lookup, never one order at a time', () => {
    const route = readFileSync(new URL('../../app/api/admin/notifications/route.ts', import.meta.url), 'utf8');
    assert.match(route, /notificationPage/);
    assert.match(route, /buyersOf/);
    assert.match(route, /PAGE_SIZE/);
    assert.doesNotMatch(route, /checkoutStore\(\)\.get\(/);
    const store = readFileSync(new URL('../admin/store.ts', import.meta.url), 'utf8');
    assert.match(store, /order by n\.created_at desc, n\.id desc/);
    assert.match(store, /\(n\.created_at, n\.id\) </);
    assert.match(store, /n\.read_at is null/);
    assert.match(store, /limit \$\{limit \+ 1\}/);
    const checkout = readFileSync(new URL('../checkout/store.ts', import.meta.url), 'utf8');
    assert.match(checkout, /async buyersOf\(/);
  });

  it('pages with Más viejos and Más nuevos, and never stacks a poll', () => {
    const page = readFileSync(new URL('../../app/admin-portal/page.tsx', import.meta.url), 'utf8');
    assert.match(page, /data-testid="admin-page-older"/);
    assert.match(page, /data-testid="admin-page-newer"/);
    assert.match(page, /data-testid="admin-page-number"/);
    assert.match(page, /'before'/);
    assert.match(page, /setTimeout\(\(\) => void loop\(\), 3000\)/);
    assert.doesNotMatch(page, /setInterval\(\(\) => void pull\(\)/);
  });

  it('shows the Pedidos table in a scroll region, and Listo still marks one read', () => {
    const page = readFileSync(new URL('../../app/admin-portal/page.tsx', import.meta.url), 'utf8');
    assert.match(page, /<table/);
    assert.match(page, />Estado</);
    assert.match(page, />Pedido</);
    assert.match(page, />Cliente</);
    assert.match(page, />Hora</);
    assert.match(page, />Listo</);
    assert.match(page, /data-testid="admin-notifications-scroll"/);
    assert.match(page, /overflowY: 'auto'/);
    assert.match(page, /maxHeight: 'calc\(100dvh - 8rem\)'/);
    assert.match(page, /2px solid var\(--chg-sunflower\)/);
    assert.match(page, /2px solid var\(--ok\)/);
    assert.doesNotMatch(page, /note\.readAt \? null/);
    assert.match(page, /data-testid="admin-notification"/);
    assert.match(page, /data-testid="admin-notification-order"/);
    assert.match(page, /data-testid="admin-notification-client"/);
    assert.match(page, /data-testid="admin-notification-time"/);
    assert.doesNotMatch(page, /sin cliente/);
    assert.match(page, /overflowWrap: 'anywhere'/);
    assert.match(page, /timeZone: 'America\/Argentina\/Buenos_Aires'/);
    assert.match(page, /'es-AR'/);
    assert.match(page, /dateTime=\{note\.createdAt\}/);
    assert.match(page, /data-testid="admin-notification-read"/);
    assert.match(page, /Listo/);
    assert.match(page, /\/api\/admin\/notifications\/\$\{note\.id\}\/read/);
    const readRoute = readFileSync(
      new URL('../../app/api/admin/notifications/[id]/read/route.ts', import.meta.url),
      'utf8',
    );
    assert.match(readRoute, /markRead/);
  });
});
