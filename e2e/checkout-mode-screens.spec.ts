import { expect, test, type Page } from '@playwright/test';

import { E2E_CHECKOUT_ADDRESS } from '../apps/web/lib/e2e-checkout';
import { installCheckoutModeMocks, type ModeStatus } from './support/checkout-mode-mocks';

/**
 * Shopper screens for operator checkout. Statuses are stubbed. No store
 * opens and no money moves.
 */

const CHAT_ID = 'e2e-checkout-modes';

const QUEUED: ModeStatus = {
  stage: 'shopping',
  phase: 'queued',
  fulfillmentMode: 'operator',
  queuePosition: 1,
};

const OTP: ModeStatus = {
  stage: 'shopping',
  phase: 'needs_human',
  fulfillmentMode: 'operator',
  challenge: {
    kind: 'otp',
    audience: 'operator',
    label: 'Ingresá el código que te envió el banco.',
  },
};

const PLACED: ModeStatus = {
  stage: 'done',
  phase: 'placed',
  payment: 'placed',
  fulfillmentMode: 'operator',
  storeOrderId: 'DIA-900',
  chargedTotalCentavos: 180_000,
  approvedCentavos: 180_000,
};

async function seedCart(page: Page) {
  await page.addInitScript(
    ({ chatId, owner }) => {
      const now = Date.now();
      const cart = {
        retailer: 'dia',
        cartId: 'e2e-cart-modes',
        total: { centavos: 180_000, display: '$1.800,00' },
        messages: [],
        lines: [
          {
            index: 0,
            skuId: 'sku-leche',
            name: 'Leche entera 1 L',
            quantity: 2,
            sellerId: '1',
            available: true,
            unitPrice: { centavos: 90_000, display: '$900,00' },
            lineTotal: { centavos: 180_000, display: '$1.800,00' },
          },
        ],
      };
      const chat = {
        v: 1,
        id: chatId,
        title: 'Leche',
        createdAt: now,
        updatedAt: now,
        orderState: 'open',
        sessionId: '11111111-1111-4111-8111-111111111111',
        blocks: [
          { kind: 'user', id: 'b-user', text: 'Leche' },
          { kind: 'cart', id: 'b-cart', cart, handoffUrl: 'https://example.test/cart' },
        ],
        snapshot: { location: { postalCode: 'C1425' } },
        cart,
        handoffUrl: 'https://example.test/cart',
        receipt: null,
      };
      localStorage.setItem('changuito:onboarding:v1', '1');
      localStorage.setItem('changuito:owner', owner);
      localStorage.setItem('changuito:chats', JSON.stringify([
        { id: chatId, title: 'Leche', createdAt: now, updatedAt: now, orderState: 'open' },
      ]));
      localStorage.setItem(`changuito:chat:${chatId}`, JSON.stringify(chat));
    },
    { chatId: CHAT_ID, owner: E2E_CHECKOUT_ADDRESS },
  );
}

async function openPay(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('composer').or(page.getByTestId('human-gate'))).toBeVisible();
  await expect(page.getByTestId('composer')).toBeVisible({ timeout: 45_000 });
  await page.getByTestId('chat-row').click();
  await page.getByTestId('cart-card').getByRole('button', { name: 'Proceder al pago' }).click();
  await expect(page.getByTestId('checkout-modal')).toBeVisible();
}

async function shot(page: Page, name: string) {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByTestId('checkout-modal').screenshot({ path: `test-results/checkout-mode-screens/${name}-light.png` });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByTestId('checkout-modal').screenshot({ path: `test-results/checkout-mode-screens/${name}-dark.png` });
  await page.emulateMedia({ colorScheme: 'light' });
}

test('UI-10 an operator shopper sees the queue, then progress without a code, then the confirmed order', async ({ page }) => {
  installCheckoutModeMocks(page, {
    fulfillmentMode: 'operator',
    mode: 'live',
    statuses: [QUEUED, OTP, PLACED],
  });
  await seedCart(page);
  await openPay(page);
  await expect(page.getByTestId('checkout-screen-op-pay')).toBeVisible();
  await page.getByTestId('checkout-lock').click();
  await expect(page.getByTestId('checkout-screen-op-queue')).toBeVisible();
  await expect(page.getByTestId('checkout-queue-position')).toContainText('1');
  await shot(page, 'op-queue');
  await expect(page.getByTestId('checkout-screen-progress')).toBeVisible({ timeout: 12_000 });
  await expect(page.getByTestId('checkout-prompt')).toHaveCount(0);
  await expect(page.getByText('Ingresá el código que te envió el banco.')).toHaveCount(0);
  await expect(page.getByText(/captcha/i)).toHaveCount(0);
  await shot(page, 'progress');
  await expect(page.getByTestId('checkout-screen-done')).toBeVisible({ timeout: 12_000 });
  await expect(page.getByTestId('checkout-coincide')).toBeVisible();
  await expect(page.getByTestId('checkout-amount-charged')).toBeVisible();
  await expect(page.getByTestId('checkout-amount-approved')).toBeVisible();
  await shot(page, 'done');
});

const QUESTION: ModeStatus = {
  stage: 'shopping',
  phase: 'needs_shopper',
  fulfillmentMode: 'operator',
  challenge: {
    kind: 'question',
    audience: 'shopper',
    label: 'El monto en la tienda es 200000 y el monto aprobado es 180000.',
    storeCentavos: 200_000,
    approvedCentavos: 180_000,
  },
  prompt: {
    label: 'El monto cambió. ¿Seguimos?',
    options: [{ label: 'No pagar', value: 'stop' }],
  },
};

const REFUNDED: ModeStatus = {
  stage: 'refunded',
  fulfillmentMode: 'operator',
  code: 'needs_human_timeout',
  error: 'Pasó el tiempo y devolvimos el pago.',
};

test('UI-11 a shopper with no Día account sees O1, then O2, then the confirmed order', async ({ page }) => {
  installCheckoutModeMocks(page, {
    fulfillmentMode: 'operator',
    mode: 'live',
    statuses: [QUEUED, PLACED],
  });
  await seedCart(page);
  await openPay(page);
  await expect(page.getByTestId('checkout-screen-op-pay')).toBeVisible();
  await expect(page.getByTestId('checkout-email')).toHaveCount(0);
  await expect(page.getByTestId('checkout-dia')).toHaveCount(0);
  await expect(page.getByTestId('checkout-lock')).toBeEnabled();
  await shot(page, 'op-pay');
  await page.getByTestId('checkout-lock').click();
  await expect(page.getByTestId('checkout-screen-op-queue')).toBeVisible();
  await shot(page, 'op-queue-dia');
  await expect(page.getByTestId('checkout-screen-done')).toBeVisible({ timeout: 12_000 });
  await expect(page.getByTestId('checkout-screen-done')).toContainText('DIA-900');
});

test('the approve screen is the lock step when the shopper pays the store', async ({ page }) => {
  installCheckoutModeMocks(page, {
    fulfillmentMode: 'mock',
    mode: 'mock',
    statuses: [],
  });
  await seedCart(page);
  await openPay(page);
  await expect(page.getByTestId('checkout-screen-approve')).toBeVisible();
  await shot(page, 'approve');
});

test('a question shows both amounts, then a refund shows the shopper line', async ({ page }) => {
  installCheckoutModeMocks(page, {
    fulfillmentMode: 'operator',
    mode: 'live',
    statuses: [QUESTION, REFUNDED],
  });
  await seedCart(page);
  await openPay(page);
  await page.getByTestId('checkout-lock').click();
  await expect(page.getByTestId('checkout-screen-question')).toBeVisible();
  await expect(page.getByTestId('checkout-amount-store')).toBeVisible();
  await expect(page.getByTestId('checkout-amount-approved')).toBeVisible();
  await shot(page, 'question');
  await expect(page.getByTestId('checkout-screen-refunded')).toBeVisible({ timeout: 12_000 });
  await shot(page, 'refunded');
});
