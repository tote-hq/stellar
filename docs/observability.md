# Observability

One order can be followed end to end by its order id: the 64-hex id the quote
returns. The web, the sandbox and the alerts all carry it. Nothing here holds
an address, a card, an OTP code, an email, a street or a typed value.

## How to debug an order

1. **The alert.** A Telegram message names the kind (`resolver_failed`,
   `stuck` or `unknown_outcome`), the first 8 hex of the order id, and the
   admin order URL. Each kind is sent at most once per order
   (`apps/web/lib/obs/telegram.ts`, deduplicated in `kv` for a day).
2. **The admin timeline.** `https://admin.changuito.me/orders/<orderId>` shows
   every event for the order, web and sandbox together, sorted by time:
   quote, basket lines, the escrow open, the account, the job's phases, each
   line's result, the total at the till, operator takeovers and handbacks,
   the shopper's answers, the close. Rows come from the `order_event` table
   (`supabase/migrations/0016_order_event.sql`). Sandbox rows are pulled from
   the job on every status poll; ingesting the same job twice inserts nothing.
3. **The logs.** Filter Workers Logs (`changuito-web`) and the Railway sandbox
   logs by the order id. In Workers Logs, search for the id. In Railway, use
   `@orderId:<orderId>`: Railway turns a JSON line into attributes and leaves
   its message empty, so a plain text search finds nothing. Every line written by this code is single-line JSON
   with allowlisted keys only (`apps/web/lib/obs/log.ts`,
   `services/sandbox/obs.py`). The web sends the id to the sandbox in the
   `x-chg-trace` header, so the sandbox's lines carry it too.
4. **The replay.** When the shopper accepted analytics, the timeline links the
   PostHog session replay for the order (`replay_linked`). The replay holds the
   chat, the checkout modal, the browser console and the `checkout_step`
   events, which carry the same order id.

## PostHog project checklist

- Session replay is on in the project.
- Authorized domains include `app.changuito.me`.
- Console log capture is on (the client also sets
  `enable_recording_console_log`). No client console call passes a personal
  value; `apps/web/lib/test/console-safety.test.ts` checks the source.
- Network capture records timings only: no headers, no bodies.
- `NEXT_PUBLIC_POSTHOG_KEY` is present on the build machine, because Next
  inlines it at build. `POSTHOG_PROJECT_ID` (numeric) is present too, for the
  admin replay link.
- The free tier has a monthly recording quota; read the current number on the
  project's billing page. If it is exceeded, set a minimum duration, or use URL
  or event triggers so recording starts only at checkout.

## What is not covered

- Shoppers who decline analytics have no replay. Their timeline and logs are
  still complete.
- Events from a sandbox worker that restarted before a poll read them are
  lost. The job's phase and result still reach the order record.
- Inside the noVNC viewer only counts are known (clicks, keys, seconds), never
  what was typed or where.
