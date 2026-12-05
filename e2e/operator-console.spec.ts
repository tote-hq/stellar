import { expect, test } from '@playwright/test';

import { ADMIN_COOKIE, signAdminCookie } from '../apps/web/lib/admin/cookie';
import { installOperatorConsoleMocks } from './support/operator-console-mocks';

/**
 * AC-09 and AC-10. The admin document is the local checkout server on
 * admin.localhost. The APIs are stubbed. No store opens and no money moves.
 */

const SECRET = 'e2e-admin-session';
const ORIGIN = 'http://admin.localhost:3124';

async function signIn(page: import('@playwright/test').Page) {
  const token = await signAdminCookie(
    { exp: Date.now() + 60 * 60 * 1000, csrf: 'e2e-csrf', jti: 'e2e-console' },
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

async function shot(page: import('@playwright/test').Page, name: string) {
  const root = page.getByTestId('operator-console');
  await page.emulateMedia({ colorScheme: 'light' });
  await root.screenshot({ path: `test-results/operator-console/${name}-light.png` });
  await page.emulateMedia({ colorScheme: 'dark' });
  await root.screenshot({ path: `test-results/operator-console/${name}-dark.png` });
  await page.emulateMedia({ colorScheme: 'light' });
}

test('AC-09 an admin sends a one-time code and the card leaves the queue', async ({ page }) => {
  installOperatorConsoleMocks(page, 'otp');
  await signIn(page);
  await page.goto(`${ORIGIN}/console`);
  await expect(page.getByTestId('operator-console')).toBeVisible();
  await expect(page.getByTestId('operator-challenge')).toBeVisible();
  await shot(page, 'otp');
  await page.getByTestId('operator-challenge-code').fill('847291');
  await page.getByTestId('operator-challenge-send').click();
  await expect(page.getByTestId('operator-challenge')).toHaveCount(0);
});

test('AC-10 Abrir navegador opens the admin screen for a captcha', async ({ page }) => {
  installOperatorConsoleMocks(page, 'captcha');
  await signIn(page);
  await page.goto(`${ORIGIN}/console`);
  await expect(page.getByRole('link', { name: 'Abrir navegador' })).toBeVisible();
  await shot(page, 'captcha');
  await page.getByRole('link', { name: 'Abrir navegador' }).click();
  await expect(page).toHaveURL(/\/orders\/e2eorder/);
  await expect(page.getByTestId('admin-order')).toBeVisible();
});
