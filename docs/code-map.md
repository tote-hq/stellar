# Code map

One index of folders and entry files, relative to the repo root. Each area says what it owns, where a flow starts, and which test covers it. No function names, signatures, or line numbers.

## Web app shell

`apps/web/app` owns the shopper UI. Pages start at `apps/web/app/page.tsx` and `apps/web/app/layout.tsx`. Privacy is `apps/web/app/privacidad`. Fixtures are `apps/web/app/dev`.
HTTP routes are the folders under `apps/web/app/api`: `apps/web/app/api/chat`, `apps/web/app/api/cart`, `apps/web/app/api/checkout`, `apps/web/app/api/deposit`, `apps/web/app/api/settle`.
Orders and account: `apps/web/app/api/order`, `apps/web/app/api/orders`, `apps/web/app/api/admin`, `apps/web/app/api/account`, `apps/web/app/api/faucet`, `apps/web/app/api/session`.
Tests: `apps/web/lib/test` and `e2e/app-shell.spec.ts`.

## Shopping agent

`apps/web/lib/agent` owns the tool loop. A turn starts at `apps/web/app/api/chat` and enters `apps/web/lib/agent/loop.ts`.
The per-file table is in `CLAUDE.md`. This map does not copy it.
Tests: `apps/web/lib/test/early-ask.test.ts`, `apps/web/lib/test/render-tools.test.ts`, `apps/web/lib/test/turn-store.test.ts`.

## Checkout

`apps/web/lib/checkout` owns checkout mode and flow. Entries: `apps/web/lib/checkout/mode.ts`, `apps/web/lib/checkout/flow.ts`, `apps/web/lib/checkout/coto-real.ts`. The instance registry is `apps/web/lib/checkout/sandbox-instances.ts`.
Quote routes: `apps/web/app/api/quote` and `apps/web/app/api/checkout/quote`. Coto real HTTP: `apps/web/app/api/checkout/coto-real`.
Tests: `apps/web/lib/test/checkout-mode.test.ts`, `apps/web/lib/test/coto-pay-footer.test.ts`, `e2e/coto-pay-footer.spec.ts`, `apps/web/lib/test/checkout-quote-route.test.ts`, `apps/web/lib/test/coto-real.test.ts`, `apps/web/lib/test/sandbox-instances.test.ts`.

## Config

`apps/web/lib/config.ts` and `scripts/config.mjs` are the two validators that must agree.
Tests: `apps/web/lib/test/config-mjs-usdc.test.ts`, `apps/web/lib/test/checkout-config.test.ts`.

## Payments and escrow

`apps/web/lib/pay` owns the deposit use case (`apps/web/lib/pay/deposit-rail.ts`). Deposit modules: `apps/web/lib/deposit.ts`, `apps/web/lib/deposit-gate.ts`, `apps/web/lib/deposit-watch.ts`. The ledger port is `apps/web/lib/ledger`.
Channels live in `apps/web/lib/server` (`apps/web/lib/server/channels.ts`), opened from `apps/web/lib/channels-open.ts` and `apps/web/lib/auth-entry.ts`.
Routes: `apps/web/app/api/deposit`, `apps/web/app/api/settle`, `apps/web/app/api/checkout/channels`. Contracts: `contracts/escrow`, `contracts/mock_usdc`. Bindings: `packages/escrow-bindings`, `packages/usdc-bindings`.
Tests: `apps/web/lib/test/deposit.test.ts`, `apps/web/lib/test/channels-open.test.ts`, `apps/web/lib/test/auth-entry.test.ts`.

## Wallet and login

`apps/web/lib/pollar.ts` is the wallet login and payment entry. Gates: `apps/web/lib/login-gate.ts`, `apps/web/lib/human-gate.ts`, `apps/web/lib/freighter-gate.ts`.
Routes: `apps/web/app/api/session`, `apps/web/app/api/human`.
Tests: `apps/web/lib/test/pollar.test.ts`, `apps/web/lib/test/login-gate.test.ts`, `apps/web/lib/test/human-gate.test.ts`, `apps/web/lib/test/freighter-gate.test.ts`.

## Supermarket MCP

`packages/mcp` speaks to the stores. Adapters: `packages/mcp/src/adapters` (entry `packages/mcp/src/adapters/registry.ts`). Catalog and compare: `packages/mcp/src/catalog`, `packages/mcp/src/catalog/compare.ts`.
Checkout driver: `packages/mcp/src/checkout/driver.ts`. Server entry: `packages/mcp/src/server.ts`. The web process links it from `apps/web/lib/mcp/boot.ts`.
Tests: `packages/mcp/src/test`.

## Sandbox

`services/sandbox` is the Python checkout browser. Entries: `services/sandbox/server.py`, `services/sandbox/checkout.py`.
The Coto Chromium policy is `services/sandbox/chromium-policy.json`.
Session cookies carried between Chromium launches, and the last session state the console shows for a closed screen, are `services/sandbox/coto_cookies.py`.
Which of several admin viewer sockets may drive a Coto screen is `services/sandbox/screen_lease.py`.
Tests: `services/sandbox/test_manual.py`, `services/sandbox/test_coto_real.py`, `services/sandbox/test_coto_profile.py`, `services/sandbox/test_operator_screen.py`.

## Database

`supabase/migrations` is the schema. The app reads and writes through `apps/web/lib/db.ts`. `scripts/db.mjs` migrates and checks invariants.
Tests: `apps/web/lib/test/db-request-scope.test.ts`.

## Admin and operator console

Pages: `apps/web/app/admin-portal`. The account screen is `apps/web/app/admin-portal/console/accounts/[id]/page.tsx`. Logic: `apps/web/lib/admin`, with `apps/web/lib/admin/gate.ts`, `apps/web/lib/admin/operator-console.ts`, `apps/web/lib/admin/operator-register.ts` (gives a newly reported account its row when the console loads), `apps/web/lib/admin/loading.ts`, `apps/web/lib/admin/control-view.ts`, `apps/web/lib/admin/account-screen.ts`, and `apps/web/lib/admin/account-page.ts`.
HTTP: `apps/web/app/api/admin`. Operator resume: `apps/web/app/api/admin/orders/[id]/resume/route.ts`. Closing an order held as unknown: `apps/web/app/api/admin/orders/[id]/resolve/route.ts`, `apps/web/lib/checkout/resolve-unknown.ts` and `apps/web/lib/checkout/store-order-claim.ts` (one store order number per order). The escrow order read from contract storage: `apps/web/lib/checkout/escrow-entry.ts`. Account screen: `apps/web/app/api/admin/accounts/[id]/session/route.ts` and `apps/web/app/api/admin/accounts/[id]/viewer/route.ts`.
Tests: `apps/web/lib/test/admin-gate.test.ts`, `apps/web/lib/test/admin-order-resume.test.ts`, `apps/web/lib/test/admin-checkout.test.ts`, `apps/web/lib/test/admin-loading.test.ts`, `apps/web/lib/test/admin-control-view.test.ts`, `apps/web/lib/test/operator-console.test.ts`, `apps/web/lib/test/account-screen.test.ts`, `apps/web/lib/test/account-page.test.ts`, `apps/web/lib/test/resolve-unknown.test.ts`, `apps/web/lib/test/resolve-unknown.integration.ts`, `e2e/operator-console.spec.ts`.

## Observability

Order timeline, structured logs and alerts: `apps/web/lib/obs`, with `apps/web/lib/obs/log.ts`, `apps/web/lib/obs/order-events.ts`, `apps/web/lib/obs/lifecycle.ts`, `apps/web/lib/obs/cart-log.ts` and `apps/web/lib/obs/telegram.ts`. Table: `supabase/migrations/0016_order_event.sql`. Admin route: `apps/web/app/api/admin/orders/[id]/events/route.ts`; rows: `apps/web/lib/admin/order-timeline.ts`. Sandbox side: `services/sandbox/obs.py`. How to use it: `docs/observability.md`.
Tests: `apps/web/lib/test/obs-log.test.ts`, `apps/web/lib/test/order-events.test.ts`, `apps/web/lib/test/lifecycle-events.test.ts`, `apps/web/lib/test/telegram-alert.test.ts`, `apps/web/lib/test/order-timeline.test.ts`, `apps/web/lib/test/cart-changed-log.test.ts`, `apps/web/lib/test/console-safety.test.ts`, `services/sandbox/test_obs.py`, `services/sandbox/test_events_flow.py`.

## Tests

Unit tests live in `apps/web/lib/test` and `packages/mcp/src/test`. Browser specs live in `e2e`.
A path in this file that disappears fails `apps/web/lib/test/code-map.test.ts`.

## Deploy

Worker settings: `apps/web/cloudflare.config.ts`. Worker entry: `apps/web/worker.ts`. Deploy notes: `DEPLOY.md`.
These three are the shopper Worker. Update this map in the same PR that moves one of them.

## Marketing site

`apps/landing` is the marketing site, separate from the shopper Worker. Home page: `apps/landing/app/page.tsx`.
Browser smoke: `e2e/landing.spec.ts`.
