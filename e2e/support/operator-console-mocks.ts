import type { Page, Route } from '@playwright/test';

/**
 * Stubbed operator console. Kept out of checkout-mocks.ts so the shopper
 * mode screens can sit beside this file. Nothing here reaches a store.
 */

const ORDER = 'e2eorder00000000000000000000000000000000000000000000000000000092';

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  });
}

export function installOperatorConsoleMocks(page: Page, kind: 'otp' | 'captcha') {
  let open = true;
  const challenge = {
    id: kind === 'otp' ? 'ch-otp' : 'ch-captcha',
    kind,
    audience: 'operator',
    expires_at: 9_000_000_000_000,
    label: kind === 'otp' ? 'Ingresá el código que te envió el banco.' : 'Resolvé la verificación del sitio.',
    orderId: ORDER,
    accountId: 'coto-1',
    chain: 'coto',
  };
  const payload = () => ({
    challenges: open ? [challenge] : [],
    accounts: [{ id: 'coto-1', chain: 'coto', status: 'busy', currentOrder: ORDER }],
    caps: {
      dia: { spentCentavos: 0, perOrderCentavos: 0, dailyCentavos: 0 },
      coto: { spentCentavos: 0, perOrderCentavos: 500_000, dailyCentavos: 2_000_000 },
    },
    modes: {
      dia: { mode: 'dry_run' },
      coto: { mode: 'operator' },
    },
    queue: [],
  });

  void page.route('**/api/admin/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/admin/session') {
      await json(route, { csrf: 'e2e-csrf' });
      return;
    }
    if (path === '/api/admin/challenges') {
      await json(route, payload());
      return;
    }
    if (path === `/api/admin/orders/${ORDER}/challenge` && route.request().method() === 'POST') {
      open = false;
      await json(route, { result: 'accepted' });
      return;
    }
    if (path.endsWith('/viewer')) {
      await json(route, { reason: 'closed' });
      return;
    }
    await json(route, {});
  });
}
