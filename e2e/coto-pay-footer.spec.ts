import { expect, test } from '@playwright/test';

/**
 * The Coto pay button is visible without scrolling. The modal comes from
 * `/dev/ui`, which 404s in production, and the quote is mocked: nothing is
 * priced, locked or paid.
 */

const QUOTE = {
  orderId: 'ab'.repeat(32),
  amount: '14400000',
  basketHash: 'cd'.repeat(32),
  timeoutSecs: 3600,
  cotoTicketCentavos: 3_247_400,
  diaMatchedCentavos: 3_247_500,
  gapCentavos: 100,
  feeCentavos: 20,
  shippingProvisionCentavos: 400_000,
  homeMinimumCentavos: 3_000_000,
  amountDisplay: '1.44 USDC',
};

for (const size of [{ width: 1280, height: 640 }, { width: 390, height: 844 }]) {
  for (const mode of ['home', 'pickup'] as const) {
    test(`${mode} at ${size.width}x${size.height}: amount and pay button are on screen`, async ({ page }, info) => {
      await page.setViewportSize(size);
      await page.route('**/api/checkout/quote', (route) => route.fulfill({ json: QUOTE }));
      await page.goto('/dev/ui');
      const modal = page.getByTestId('coto-real-modal');
      await expect(async () => {
        await page.getByTestId('fixture-coto-pay').click();
        await expect(modal).toBeVisible({ timeout: 1000 });
      }).toPass();
      const pay = page.getByTestId('coto-real-lock');
      await expect(pay).toBeInViewport({ ratio: 1 });
      await expect(pay).toBeDisabled();

      if (mode === 'home') {
        await page.locator('#coto-real-street').fill('Calle Falsa');
        await page.locator('#coto-real-number').fill('123');
      } else {
        await page.getByTestId('checkout-fulfillment-pickup').check();
        await expect(page.locator('#coto-real-city')).toHaveCount(0);
      }
      await page.getByTestId('coto-real-use-postal').click();
      await expect(pay).toBeEnabled();
      // A fresh scroll position: Playwright scrolled the body to click.
      await page.locator('.modal-pay-body').evaluate((el) => { el.scrollTop = 0; });
      await expect(pay).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId('coto-real-foot')).toContainText('1.44 USDC');
      // Fails when something, such as the cookie notice, covers the button.
      await pay.click({ trial: true });
      await page.screenshot({ path: info.outputPath('modal.png') });

      await page.locator('.modal-pay-more summary').last().click();
      await expect(page.getByTestId('coto-real-lines').locator('li')).toHaveCount(6);
      await expect(pay).toBeInViewport({ ratio: 1 });
    });
  }
}

test('pickup with no city asks for it, and an error shows next to the button', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.route('**/api/checkout/quote', (route) => route.fulfill({ status: 400, json: { error: 'Falta la ciudad.' } }));
  await page.goto('/dev/ui');
  await expect(async () => {
    await page.getByTestId('fixture-coto-pay-no-city').click();
    await expect(page.getByTestId('coto-real-modal')).toBeVisible({ timeout: 1000 });
  }).toPass();
  await page.getByTestId('checkout-fulfillment-pickup').check();
  await expect(page.locator('#coto-real-city')).toBeVisible();
  await page.getByTestId('coto-real-use-postal').click();
  await expect(page.getByTestId('coto-real-foot').getByTestId('coto-real-error')).toBeInViewport({ ratio: 1 });
});
