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

const SAMPLE_NOW = Date.now();
const OTP_ORDER = `ab12cd${'a'.repeat(58)}`;
const PUSH_ORDER = `bb22ee${'b'.repeat(58)}`;
const CAPTCHA_ORDER = `cc33ff${'c'.repeat(58)}`;
const QUEUE_A = `dd44aa${'d'.repeat(58)}`;
const QUEUE_B = `ee55bb${'e'.repeat(58)}`;

function account(
  id: string,
  chain: 'dia' | 'coto',
  status: 'free' | 'busy' | 'paused' | 'off',
  currentOrder: string | null,
  extra: { lockedAt?: number | null; pausedReason?: string | null } = {},
) {
  return {
    id,
    chain,
    status,
    currentOrder,
    lockedAt: extra.lockedAt ?? null,
    pausedReason: extra.pausedReason ?? null,
  };
}

/** The O3 sample: three challenges, four accounts, two queued orders. */
export function o3ConsoleBody() {
  return {
    challenges: [
      {
        id: 'ch-otp',
        kind: 'otp',
        audience: 'operator',
        expires_at: SAMPLE_NOW + 125_000,
        label: 'Código del banco',
        orderId: OTP_ORDER,
        accountId: 'coto-1',
        chain: 'coto',
      },
      {
        id: 'ch-push',
        kind: 'bank_push',
        audience: 'operator',
        expires_at: SAMPLE_NOW + 400_000,
        label: 'Aprobación del banco',
        orderId: PUSH_ORDER,
        accountId: 'coto-2',
        chain: 'coto',
      },
      {
        id: 'ch-captcha',
        kind: 'captcha',
        audience: 'operator',
        expires_at: SAMPLE_NOW + 500_000,
        label: 'Verificación del sitio',
        orderId: CAPTCHA_ORDER,
        accountId: 'coto-3',
        chain: 'coto',
      },
    ],
    accounts: [
      account('coto-1', 'coto', 'busy', OTP_ORDER, { lockedAt: SAMPLE_NOW - 2 * 60_000 }),
      account('coto-2', 'coto', 'busy', PUSH_ORDER, { lockedAt: SAMPLE_NOW - 60_000 }),
      account('coto-3', 'coto', 'paused', null, { pausedReason: 'unknown_outcome' }),
      account('dia-1', 'dia', 'free', null),
    ],
    caps: {
      dia: { spentCentavos: 0, perOrderCentavos: 0, dailyCentavos: 0 },
      coto: { spentCentavos: 120_000, perOrderCentavos: 500_000, dailyCentavos: 2_000_000 },
    },
    modes: {
      dia: { mode: 'mock' },
      coto: { mode: 'operator' },
    },
    queue: [
      { chain: 'coto', orderId: QUEUE_A, position: 1 },
      { chain: 'coto', orderId: QUEUE_B, position: 2 },
    ],
  };
}

export function emptyConsoleBody() {
  return {
    challenges: [],
    accounts: [],
    caps: {
      dia: { spentCentavos: 0, perOrderCentavos: 0, dailyCentavos: 0 },
      coto: { spentCentavos: 0, perOrderCentavos: 0, dailyCentavos: 0 },
    },
    modes: {
      dia: { mode: 'off' },
      coto: { mode: 'off' },
    },
    queue: [],
  };
}

export function installConsoleFixture(page: Page, body: unknown) {
  void page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/admin/session') {
      await json(route, { csrf: 'e2e-csrf' });
      return;
    }
    if (path === '/api/admin/challenges') {
      await json(route, body);
      return;
    }
    await json(route, {});
  });
}
