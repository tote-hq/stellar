import { expect, test, type Page } from '@playwright/test';

import { ADMIN_COOKIE, signAdminCookie } from '../apps/web/lib/admin/cookie';
import { installAdminDeskMocks, installUsdcMocks, SAMPLE_ORDER } from './support/admin-pages-mocks';
import { emptyConsoleBody, installConsoleFixture, o3ConsoleBody } from './support/operator-console-mocks';

/**
 * OC-10…OC-14 and AP-05…AP-12. Stubbed admin APIs. No store and no charge.
 */

const SECRET = 'e2e-admin-session';
const ORIGIN = 'http://admin.localhost:3124';

async function signIn(page: Page) {
  const token = await signAdminCookie(
    { exp: Date.now() + 60 * 60 * 1000, csrf: 'e2e-csrf', jti: 'e2e-admin-pages' },
    SECRET,
  );
  if (!token) throw new Error('admin cookie was not signed');
  await page.context().addCookies([
    {
      name: ADMIN_COOKIE,
      value: token,
      url: `${ORIGIN}/`,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    },
    {
      name: 'chg_consent',
      value: 'granted',
      url: `${ORIGIN}/`,
    },
  ]);
}

test('OC-10 to OC-13 the console matches O3 on desktop and on a phone', async ({ page }) => {
  installConsoleFixture(page, o3ConsoleBody());
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${ORIGIN}/console`);
  await expect(page.getByTestId('operator-console')).toBeVisible();
  await expect(page.getByText('esperando código')).toBeVisible();
  await expect(page.getByTestId('operator-mode-chip-coto')).toContainText('operador');
  await expect(page.getByTestId('operator-mode-chip-dia')).toContainText('simulado');

  const accounts = await page.getByTestId('operator-col-accounts').boundingBox();
  const challenges = await page.getByTestId('operator-col-challenges').boundingBox();
  const orders = await page.getByTestId('operator-col-orders').boundingBox();
  expect(accounts && challenges && orders).toBeTruthy();
  expect(accounts!.x).toBeLessThan(challenges!.x);
  expect(challenges!.x).toBeLessThan(orders!.x);

  const first = page.getByTestId('operator-challenge').first();
  const width = await first.evaluate((el) => getComputedStyle(el).borderTopWidth);
  expect(width).toBe('2px');
  const rest = page.getByTestId('operator-challenge').nth(1);
  expect(await rest.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('1px');

  const before = await first.innerText();
  await expect.poll(async () => first.innerText(), { timeout: 4000 }).not.toBe(before);

  await page.screenshot({ path: 'test-results/operator-console/o3-desktop.png' });

  await page.setViewportSize({ width: 390, height: 844 });
  const phoneChallenges = await page.getByTestId('operator-col-challenges').boundingBox();
  const phoneAccounts = await page.getByTestId('operator-col-accounts').boundingBox();
  const phoneOrders = await page.getByTestId('operator-col-orders').boundingBox();
  expect(phoneChallenges!.y).toBeLessThan(phoneAccounts!.y);
  expect(phoneAccounts!.y).toBeLessThan(phoneOrders!.y);
  await page.screenshot({ path: 'test-results/operator-console/o3-phone.png' });
});

test('AH-02 the account page header shows the modes the server sent', async ({ page }) => {
  installConsoleFixture(page, o3ConsoleBody());
  await signIn(page);
  await page.goto(`${ORIGIN}/console/accounts/coto-1`);
  await expect(page.getByTestId('operator-mode-chip-coto')).toContainText('operador');
  await expect(page.getByTestId('operator-mode-chip-dia')).toContainText('simulado');
});

test('OC-14 every console section has its empty sentence', async ({ page }) => {
  installConsoleFixture(page, emptyConsoleBody());
  await signIn(page);
  await page.goto(`${ORIGIN}/console`);
  await expect(page.getByText('El worker no reporta cuentas.')).toBeVisible();
  await expect(page.getByText('No hay desafíos. Cuando una cuenta necesite un código o una aprobación, aparece acá.')).toBeVisible();
  await expect(page.getByText('No hay pedidos en curso.')).toBeVisible();
  await expect(page.getByText('Sin topes: no compra con operador.').first()).toBeVisible();
});

test('AP-05 to AP-09 Pedidos keeps one row per note, Listo and the short id', async ({ page }) => {
  installAdminDeskMocks(page, 'rows');
  await signIn(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${ORIGIN}/`);
  await expect(page.getByTestId('admin-notification')).toHaveCount(3);
  await expect(page.getByText('3 sin atender')).toBeVisible();
  await expect(page.getByText(SAMPLE_ORDER)).toHaveCount(0);
  await expect(page.getByText('GABC…WXYZ')).toBeVisible();
  await expect(page.getByLabel('Sin cliente').first()).toBeVisible();

  const open = page.getByTestId('admin-filter-open');
  const all = page.getByTestId('admin-filter-all');
  await expect(open).toHaveAttribute('aria-pressed', 'true');
  await expect(all).toHaveAttribute('aria-pressed', 'false');
  expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  const sms = page.getByTestId('admin-notification').filter({ hasText: 'código SMS' });
  await sms.getByRole('button', { name: 'Copiar' }).click();
  await expect(sms.getByRole('button', { name: 'Copiado' })).toBeVisible();
  await expect.poll(async () => page.evaluate(() => navigator.clipboard.readText())).toBe(SAMPLE_ORDER);

  await sms.getByTestId('admin-notification-read').click();
  await expect(page.getByTestId('admin-notification')).toHaveCount(2);
  await all.click();
  await expect(page.getByTestId('admin-notification')).toHaveCount(3);
  const readBorder = await sms.locator('td').first().evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(readBorder).toBe('rgb(26, 127, 75)');
  const other = page.getByTestId('admin-notification').filter({ hasText: 'quedó hecho' });
  const openBorder = await other.locator('td').first().evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(openBorder).toBe('rgb(244, 185, 66)');

  await page.screenshot({ path: 'test-results/admin-pages/pedidos-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
  expect(overflow).toBe(true);
  await page.screenshot({ path: 'test-results/admin-pages/pedidos-phone.png' });
});

test('AP-11 an empty desk says there is nothing to attend', async ({ page }) => {
  installAdminDeskMocks(page, 'empty');
  await signIn(page);
  await page.goto(`${ORIGIN}/`);
  await expect(page.getByText('No hay pedidos para atender.')).toBeVisible();
  await page.getByTestId('admin-filter-all').click();
  await expect(page.getByText('Todavía no hay pedidos.')).toBeVisible();
});

test('AP-12 Moneda de prueba stays inside 40rem and keeps the card order', async ({ page }) => {
  installUsdcMocks(page);
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${ORIGIN}/usdc`);
  await expect(page.getByTestId('admin-usdc-guest')).toBeVisible();
  const column = await page.getByTestId('admin-usdc-column').boundingBox();
  expect(column!.width).toBeLessThanOrEqual(640);
  const guest = await page.getByTestId('admin-usdc-guest').boundingBox();
  const signedIn = await page.getByTestId('admin-usdc-signed-in').boundingBox();
  expect(guest!.y).toBeLessThan(signedIn!.y);
  await page.screenshot({ path: 'test-results/admin-pages/usdc-desktop.png' });
});

test('PB-05 the Coto screen opens above the timeline, in view', async ({ page }) => {
  const viewer = 'https://viewer.test/viewer/?job=job-1&part=screen';
  await page.route('https://viewer.test/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Coto</p>' }));
  await page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/admin/session') return json({ csrf: 'e2e-csrf' });
    if (path.endsWith('/control')) {
      if (route.request().method() === 'POST') return json({ result: 'rejected', control: 'human', phase: 'needs_human', mine: null });
      return json({ control: 'human', phase: 'needs_human', mine: null });
    }
    if (path.endsWith('/viewer')) return json({ url: viewer, jobId: 'job-1', ticket: 'e2e-ticket' });
    if (path.endsWith('/events')) {
      return json({
        replayUrl: null,
        events: Array.from({ length: 30 }, (_, i) => ({
          orderId: SAMPLE_ORDER, source: 'web', seq: null, kind: 'quote', at: Date.UTC(2026, 11, 15, 12, 0, i), detail: { chain: 'coto' },
        })),
      });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${ORIGIN}/orders/${SAMPLE_ORDER}`);
  await expect(page.getByTestId('admin-timeline-row')).toHaveCount(30);
  await page.getByTestId('admin-open-viewer').click();
  const screen = page.getByTestId('admin-coto-viewer');
  await expect(screen).toBeInViewport({ ratio: 0.95 });
  const top = (await screen.boundingBox())!.y;
  expect(top).toBeLessThan((await page.getByTestId('admin-order-timeline').boundingBox())!.y);
});

test('OC-07 the order page has one control button and shows what a press did', async ({ page }) => {
  let held = false;
  await page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/admin/session') return json({ csrf: 'e2e-csrf' });
    if (path.endsWith('/control')) {
      if (route.request().method() === 'GET') {
        return json(held ? { control: 'human', phase: 'needs_human', mine: true } : { control: 'agent', phase: 'shop', mine: null });
      }
      const to = (route.request().postDataJSON() as { to: string }).to;
      if (to === 'agent') return json({ result: 'rejected', control: 'human', phase: 'needs_human', mine: true });
      held = true;
      return json({ result: 'accepted', control: 'human', phase: 'needs_human', mine: true });
    }
    if (path.endsWith('/events')) return json({ replayUrl: null, events: [] });
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  await signIn(page);
  await page.goto(`${ORIGIN}/orders/${SAMPLE_ORDER}`);
  const plate = page.getByRole('region', { name: 'Control de la compra' });
  await expect(plate.getByRole('button')).toHaveText(['Tomar control']);
  await expect(page.getByRole('button', { name: 'Continuar' })).toHaveCount(0);
  await plate.getByRole('button').click();
  await expect(page.getByTestId('admin-control-badge')).toHaveText('Tenés el control');
  await expect(page.getByTestId('admin-control-result')).toHaveText('Listo, tenés el control.');
  await expect(plate.getByRole('button')).toHaveText(['Devolver al agente']);
  await plate.getByRole('button').click();
  await expect(page.getByTestId('admin-control-result')).toContainText('todavía no puede seguir');
});

test('MF-07 the order page guides a manual finish and shows how the check went', async ({ page }) => {
  let finish: string | null = null;
  const sent: unknown[] = [];
  await page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/admin/session') return json({ csrf: 'e2e-csrf' });
    if (path.endsWith('/finish')) {
      sent.push(route.request().postDataJSON());
      finish = sent.length === 1 ? 'not_found' : 'placed';
      return json({ result: 'accepted' });
    }
    if (path.endsWith('/control')) {
      return finish === 'placed'
        ? json({ control: null, phase: 'placed', mine: null, step: 'checkout', finish, limitCentavos: 347400 })
        : json({ control: 'human', phase: 'needs_human', mine: true, step: 'checkout', finish, limitCentavos: 347400 });
    }
    if (path.endsWith('/events')) return json({ replayUrl: null, events: [] });
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  await signIn(page);
  await page.goto(`${ORIGIN}/orders/${SAMPLE_ORDER}`);
  const box = page.getByRole('region', { name: 'Terminar a mano' });
  await expect(box.getByRole('heading', { level: 2 })).toHaveText('El robot se frenó en: Pasar por la caja');
  await expect(box).toContainText('No pagues más de $');
  const note = page.getByTestId('admin-finish-note');
  const button = box.getByRole('button', { name: 'Ya hice la compra' });
  await button.click();
  await expect(note).toContainText('solo números');
  expect(sent).toEqual([]);
  await box.getByLabel('Número de pedido de Coto').fill('12.345.678');
  await button.click();
  await expect(note).toContainText('no aparece en Mis pedidos');
  await button.click();
  await expect(note).toContainText('Compra confirmada');
  await expect(button).toHaveCount(0);
  expect(sent).toEqual([{ orderNumber: '12345678' }, { orderNumber: '12345678' }]);
});

async function resolvePage(page: Page, escrow: string | null, results: string[]): Promise<unknown[]> {
  const sent: unknown[] = [];
  await page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/admin/session') return json({ csrf: 'e2e-csrf' });
    if (path.endsWith('/resolve')) {
      if (route.request().method() === 'GET') return json({ escrow });
      expect(route.request().headers()['x-csrf-token']).toBe('e2e-csrf');
      sent.push(route.request().postDataJSON());
      return json({ result: results[sent.length - 1] });
    }
    if (path.endsWith('/control')) return json({ control: null, phase: 'payment', mine: null });
    if (path.endsWith('/events')) return json({ replayUrl: null, events: [] });
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  await signIn(page);
  await page.goto(`${ORIGIN}/orders/${SAMPLE_ORDER}`);
  return sent;
}

test('RU-18 RU-19 a purchase that exists needs a second press, and a refusal keeps the number', async ({ page }) => {
  const sent = await resolvePage(page, 'open', ['used', 'settled']);
  const box = page.getByRole('region', { name: 'Resolver el pedido' });
  const note = page.getByTestId('admin-resolve-note');
  await box.getByRole('button', { name: 'La compra existe' }).click();
  await expect(note).toContainText('solo números');
  await box.getByLabel('Número del pedido que encontraste').fill('87.654.321');
  await box.getByRole('button', { name: 'La compra existe' }).click();
  await expect(box).toContainText('Número de pedido: 87654321');
  await page.screenshot({ path: 'test-results/admin-pages/resolve-confirm.png' });
  await box.getByRole('button', { name: 'Volver' }).click();
  expect(sent).toEqual([]);
  await box.getByRole('button', { name: 'La compra existe' }).click();
  await page.getByTestId('admin-resolve-confirm').click();
  await expect(note).toContainText('ya es de otra compra');
  await expect(box.getByLabel('Número del pedido que encontraste')).toHaveValue('87.654.321');
  await box.getByRole('button', { name: 'La compra existe' }).click();
  await page.getByTestId('admin-resolve-confirm').click();
  await expect(note).toContainText('quedó cobrado');
  await expect(box.getByRole('button')).toHaveCount(0);
  expect(sent).toEqual(Array(2).fill({ outcome: 'placed', orderNumber: '87654321' }));
});

test('RU-18 no purchase needs a second press and refunds, also on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sent = await resolvePage(page, 'open', ['refunded']);
  const box = page.getByRole('region', { name: 'Resolver el pedido' });
  await page.screenshot({ path: 'test-results/admin-pages/resolve-phone.png', fullPage: true });
  await box.getByRole('button', { name: 'No hubo compra' }).click();
  await expect(box).toContainText('devolverle el depósito');
  expect(sent).toEqual([]);
  expect((await page.getByTestId('admin-resolve-confirm').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  await page.getByTestId('admin-resolve-confirm').click();
  await expect(page.getByTestId('admin-resolve-note')).toContainText('volvió al cliente');
  expect(sent).toEqual([{ outcome: 'not_placed' }]);
});

test('RU-20 a closed escrow has one button, and an order that is not held has none', async ({ page }) => {
  const sent = await resolvePage(page, 'refunded', ['refunded']);
  const box = page.getByRole('region', { name: 'Resolver el pedido' });
  await expect(box.getByRole('button')).toHaveText(['Cerrar el pedido']);
  await box.getByRole('button').click();
  await page.getByTestId('admin-resolve-confirm').click();
  await expect(page.getByTestId('admin-resolve-note')).toContainText('volvió al cliente');
  expect(sent).toEqual([{ outcome: 'closed' }]);

  await page.unrouteAll();
  const loaded = page.waitForResponse((res) => res.url().endsWith('/resolve'));
  await resolvePage(page, null, []);
  await loaded;
  await expect(page.getByTestId('admin-order')).toBeVisible();
  await expect(box).toHaveCount(0);
});

test('AP-13 the order page shows the timeline and the replay link', async ({ page }) => {
  const replay = 'https://us.posthog.com/project/12345/replay/0193b2a0-7c1e-7a3b-9f00-1234567890ab';
  const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);
  await page.route('**/api/admin/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/admin/session') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ csrf: 'e2e-csrf' }) });
    }
    if (path === `/api/admin/orders/${SAMPLE_ORDER}/events`) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'cache-control': 'no-store' },
        body: JSON.stringify({
          replayUrl: replay,
          events: [
            { orderId: SAMPLE_ORDER, source: 'sandbox', seq: 1, kind: 'operator_takeover', at: t0 + 2000, detail: { admin: '0123456789ab', phase: 'shop' } },
            { orderId: SAMPLE_ORDER, source: 'web', seq: null, kind: 'quote', at: t0, detail: { chain: 'coto' } },
          ],
        }),
      });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  await signIn(page);
  await page.goto(`${ORIGIN}/orders/${SAMPLE_ORDER}`);
  const timeline = page.getByTestId('admin-order-timeline');
  await expect(timeline).toBeVisible();
  const rows = timeline.getByTestId('admin-timeline-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Cotización');
  await expect(rows.nth(1)).toContainText('operador 0123456789ab');
  await expect(page.getByTestId('admin-replay-link')).toHaveAttribute('href', replay);
});
