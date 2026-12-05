import type { Page, Route } from '@playwright/test';

import { E2E_CHECKOUT_ADDRESS } from '../../apps/web/lib/e2e-checkout';

/**
 * Stubbed checkout for the mode screens.
 *
 * Kept out of checkout-mocks.ts so the operator-console fixtures can sit
 * beside this file. Nothing here is forwarded to the dev server.
 */

export const MODE_ORDER_ID = 'e2eorder00000000000000000000000000000000000000000000000000000091';

const OPEN_SIG = 'e2e-open-sig';

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  });
}

export interface ModeStatus {
  stage: 'shopping' | 'done' | 'refunded' | 'quoted';
  phase?: string | null;
  payment?: string | null;
  fulfillmentMode?: 'operator' | 'mock' | 'dry_run' | 'self';
  queuePosition?: number;
  chargedTotalCentavos?: number;
  approvedCentavos?: number;
  storeOrderId?: string | null;
  code?: string;
  error?: string | null;
  mode?: 'live' | 'demo' | 'mock';
  challenge?: {
    kind: string;
    audience: string;
    label: string;
    storeCentavos?: number;
    approvedCentavos?: number;
  };
  prompt?: { label: string; options?: { label: string; value: string }[] | null };
}

export function installCheckoutModeMocks(
  page: Page,
  script: {
    fulfillmentMode: 'operator' | 'mock';
    mode: 'live' | 'mock' | 'demo';
    statuses: ModeStatus[];
  },
) {
  const calls = { status: 0, start: 0 };
  let began = 0;
  const holdMs = 6_000;
  const at = () => {
    if (!began) began = Date.now();
    return Math.min(Math.floor((Date.now() - began) / holdMs), Math.max(script.statuses.length - 1, 0));
  };
  const base = {
    orderId: MODE_ORDER_ID,
    phase: null,
    payment: null,
    storeOrderId: null,
    openSig: OPEN_SIG,
    closeSig: null,
    handoffUrl: null,
    amountDisplay: '1.00',
    error: null,
    mode: script.mode,
    alert: null,
    fulfillmentMode: script.fulfillmentMode,
    approvedCentavos: 180_000,
  };

  void page.route('**/api/session/login', async (route) => {
    await json(route, { ok: true });
  });
  void page.route('**/api/balance**', async (route) => {
    await json(route, {
      address: E2E_CHECKOUT_ADDRESS,
      xlm: '10',
      usdc: '5000000',
      usdcDisplay: '5.00',
      trustline: 'ok',
      network: 'testnet',
    });
  });
  void page.route('**/api/checkout/quote', async (route) => {
    await json(route, {
      orderId: MODE_ORDER_ID,
      amount: '1000000',
      amountCents: 100,
      amountDisplay: '1.00',
      basketHash: 'ab'.repeat(32),
      timeoutSecs: 900,
      arsPerUsd: 1100,
      rateSource: 'e2e-fixture',
      subtotalCentavos: 180_000,
      shippingCentavos: 0,
      totalCentavos: 180_000,
      postalCode: 'C1425',
      postalSource: 'chat',
      chatPostalCode: 'C1425',
      programId: 'C'.repeat(56),
      usdcMint: 'C'.repeat(56),
      mode: script.mode,
      fulfillmentMode: script.fulfillmentMode,
    });
  });
  void page.route('**/api/profile**', async (route) => {
    await json(route, { complete: false }, route.request().method() === 'GET' ? 404 : 200);
  });
  void page.route('**/api/checkout/open', async (route) => {
    await json(route, { openSig: OPEN_SIG });
  });
  void page.route('**/api/checkout/start', async (route) => {
    calls.start += 1;
    await json(route, { ...base, ...script.statuses[at()] });
  });
  void page.route('**/api/checkout/status**', async (route) => {
    calls.status += 1;
    await json(route, { ...base, ...script.statuses[at()] });
  });
  void page.route('**/api/chat', async (route) => {
    await json(route, { error: 'e2e checkout does not call the model' }, 599);
  });
  void page.route('**/api/faucet**', async (route) => {
    await json(route, { error: 'e2e checkout does not call the faucet' }, 599);
  });

  return calls;
}
