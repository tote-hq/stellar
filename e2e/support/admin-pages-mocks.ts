import type { Page, Route } from '@playwright/test';

/**
 * Stubbed Pedidos and Moneda de prueba. The routes are the ones the pages
 * call: /api/admin/notifications and /api/admin/usdc-source.
 */

const ORDER_A = `d734e4${'71'.repeat(29)}`;
const ORDER_B = `aa11bb${'22'.repeat(29)}`;
const WALLET = `GABC${'q'.repeat(48)}WXYZ`;

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  });
}

export function sampleNotes() {
  const now = Date.now();
  return [
    {
      id: 'n1',
      kind: 'needs_human',
      orderId: ORDER_A,
      body: 'El pago pide un código SMS.',
      createdAt: new Date(now - 30_000).toISOString(),
      readAt: null,
      buyer: WALLET,
    },
    {
      id: 'n2',
      kind: 'placed',
      orderId: ORDER_B,
      body: 'El pedido quedó hecho.',
      createdAt: new Date(now - 5 * 60_000).toISOString(),
      readAt: null,
      buyer: null,
    },
    {
      id: 'n3',
      kind: 'needs_shopper',
      orderId: ORDER_A,
      body: 'Falta una respuesta del cliente.',
      createdAt: new Date(now - 3 * 60 * 60_000).toISOString(),
      readAt: null,
      buyer: null,
    },
  ];
}

export const SAMPLE_ORDER = ORDER_A;

export function installAdminDeskMocks(page: Page, kind: 'rows' | 'empty') {
  const notes = kind === 'empty' ? [] : sampleNotes();
  void page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/admin/session') {
      await json(route, { csrf: 'e2e-csrf' });
      return;
    }
    if (path === '/api/admin/notifications' && route.request().method() === 'GET') {
      await json(route, { notifications: notes });
      return;
    }
    if (path.endsWith('/read') && route.request().method() === 'POST') {
      const id = path.split('/')[4];
      const note = notes.find((row) => row.id === id);
      if (note) note.readAt = new Date().toISOString();
      await json(route, { ok: true });
      return;
    }
    await json(route, {});
  });
}

export function installUsdcMocks(page: Page) {
  void page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/admin/session') {
      await json(route, { csrf: 'e2e-csrf' });
      return;
    }
    if (path === '/api/admin/usdc-source' && route.request().method() === 'GET') {
      await json(route, {
        usdc_source_guest: { value: 'mock', updatedAt: '2026-01-01T15:00:00.000Z' },
        usdc_source_signed_in: { value: 'circle', updatedAt: '2026-01-02T15:00:00.000Z' },
      });
      return;
    }
    await json(route, {});
  });
}
