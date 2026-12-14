import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

import type { CheckoutRecord } from '../checkout/store.ts';

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.CHG_SESSION_SECRET = 'session-test-secret';
env.SANDBOX_URL = 'https://sandbox.lifecycle.test';
env.SANDBOX_TOKEN = 'tok';
const TOKEN = 'test-bot-token-SENTINEL-278';
delete env.DATABASE_URL;

const BUYER = Keypair.random().publicKey();
const REPLAY = '0193b2a0-7c1e-7a3b-9f00-1234567890ab';
const escrow = { status: 'open' as 'open' | 'settled' | 'refunded', refundThrows: false, refunds: 0 };
let job: Record<string, unknown> = {};

mock.module(new URL('../checkout/escrow-server.ts', import.meta.url).href, {
  namedExports: {
    async readOrder(orderId: string) {
      const now = Math.floor(Date.now() / 1000);
      return {
        orderId, buyer: BUYER, amount: 10_000_000n, basketHash: 'ab'.repeat(32),
        status: escrow.status, openedAt: now - 30, deadline: now + 3600, receiptHash: '00'.repeat(32),
      };
    },
    async settleOrder() {
      escrow.status = 'settled';
      return '11'.repeat(32);
    },
    async refundOrder() {
      if (escrow.refundThrows) throw new Error('fetch failed at https://rpc.secret.example/?key=SENTINEL');
      escrow.refunds += 1;
      escrow.status = 'refunded';
      return '22'.repeat(32);
    },
    async ordersOf() {
      return [];
    },
  },
});

function record(orderId: string, over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return {
    orderId,
    buyer: BUYER,
    amount: '10000000',
    amountCents: 1000,
    basketHash: 'ab'.repeat(32),
    arsPerUsd: 1000,
    totalDisplay: '$10.00',
    retailer: 'coto',
    lines: [
      { name: 'Leche', skuId: 'sku-1', quantity: 2, lineTotal: '200000' },
      { name: 'Pan', skuId: 'sku-2', quantity: 1, lineTotal: '47400' },
    ],
    handoffUrl: null,
    createdAt: Date.now(),
    jobId: 'job-life',
    openSig: 'cd'.repeat(32),
    checkoutKind: 'coto_real_v1',
    mode: 'live',
    startedAt: Date.now(),
    fulfillmentMode: { mode: 'operator' },
    ...over,
  } as CheckoutRecord;
}


describe('telegram alert (#278)', { concurrency: false }, () => {
  let GET: (req: Request) => Promise<Response>;
  let cookie: string;
  let store: { set: (rec: CheckoutRecord) => Promise<void> };
  const sends: { url: string; body: { chat_id: string; text: string } }[] = [];
  const lines: string[] = [];
  let sendThrows = false;

  before(async () => {
    const { mintUserToken, USER_COOKIE } = await import('../login-gate.ts');
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests((line) => lines.push(line));
    cookie = `${USER_COOKIE}=${encodeURIComponent(await mintUserToken(BUYER, 'session-test-secret'))}`;
    store = (await import('../checkout/store.ts')).checkoutStore() as never;
    GET = (await import('../../app/api/checkout/status/route.ts')).GET;
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (/\/jobs\/[^/?]+$/.test(url)) return Response.json(job);
      return new Response('{}', { status: 500 });
    });
    mock.method(console, 'error', () => {});
  });

  beforeEach(async () => {
    const { __setTelegramForTests } = await import('../obs/telegram.ts');
    __setTelegramForTests(null);
    __setTelegramForTests({
      fetch: (async (url: string, init: RequestInit) => {
        if (sendThrows) throw new TypeError(`fetch failed for ${url}`);
        sends.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
    sends.length = 0;
    lines.length = 0;
    sendThrows = false;
    env.TELEGRAM_BOT_TOKEN = TOKEN;
    env.TELEGRAM_CHAT_ID = '-100123';
    escrow.status = 'open';
    escrow.refundThrows = false;
    job = { job_id: 'job-life', status: 'running', phase: 'shop', events: [] };
  });

  after(async () => {
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    const { __setTelegramForTests } = await import('../obs/telegram.ts');
    __setObsSinkForTests(null);
    __setTelegramForTests(null);
    delete env.TELEGRAM_BOT_TOKEN;
    delete env.TELEGRAM_CHAT_ID;
    mock.reset();
  });

  const poll = (orderId: string) =>
    GET(new Request(`https://app.changuito.me/api/checkout/status?orderId=${orderId}`, { headers: { cookie } }));

  it('missing token or chat id sends nothing and does not throw', async () => {
    const { sendAlert } = await import('../obs/telegram.ts');
    delete env.TELEGRAM_BOT_TOKEN;
    await sendAlert('b1'.repeat(32), 'stuck');
    env.TELEGRAM_BOT_TOKEN = TOKEN;
    delete env.TELEGRAM_CHAT_ID;
    await sendAlert('b1'.repeat(32), 'stuck');
    assert.equal(sends.length, 0);
  });

  it('resolver_failed sends one message per order', async () => {
    const first = 'b2'.repeat(32);
    const second = 'b3'.repeat(32);
    await store.set(record(first, { closeFailures: 3 }));
    await store.set(record(second, { closeFailures: 3 }));
    await poll(first);
    await poll(first);
    await poll(second);
    assert.equal(sends.length, 2);
    assert.match(sends[0]!.body.text, /resolver_failed/);
    assert.equal(sends[0]!.body.chat_id, '-100123');
  });

  it('a second poll with the dedupe key set sends nothing', async () => {
    const { __setTelegramForTests } = await import('../obs/telegram.ts');
    const orderId = 'b4'.repeat(32);
    const keys = new Set([`alert:${orderId}:resolver_failed`]);
    __setTelegramForTests({
      fetch: (async () => { sends.push({ url: '', body: { chat_id: '', text: '' } }); return Response.json({}); }) as typeof fetch,
      store: { async get(key) { return keys.has(key) ? 1 : undefined; }, async set(key) { keys.add(key); } },
    });
    await store.set(record(orderId, { closeFailures: 3 }));
    await poll(orderId);
    await poll(orderId);
    assert.equal(sends.length, 0);
  });

  it('unknown_outcome sends once', async () => {
    const orderId = 'b5'.repeat(32);
    await store.set(record(orderId));
    job = { job_id: 'job-life', status: 'done', phase: 'payment', result: { payment: 'unknown' }, events: [] };
    await poll(orderId);
    await poll(orderId);
    await poll(orderId);
    const unknown = sends.filter((send) => send.body.text.includes('unknown_outcome'));
    assert.equal(unknown.length, 1);
  });

  it('the message carries the kind, an 8-hex order prefix and the admin URL, never an amount or a buyer', async () => {
    const { alertText, sendAlert } = await import('../obs/telegram.ts');
    const orderId = 'c0ffee12'.repeat(8);
    await sendAlert(orderId, 'stuck');
    const text = sends[0]!.body.text;
    assert.equal(text, alertText('stuck', orderId));
    assert.match(text, /^⚠️ stuck\n/);
    assert.match(text, /Pedido c0ffee12\n/);
    assert.match(text, new RegExp(`https://admin\\.changuito\\.me/orders/${orderId}$`));
    for (const bad of [BUYER, '247400', '$', 'Leche', 'USDC']) assert.equal(text.includes(bad), false, bad);
  });

  it('a failed send logs alert_failed and the poll response is unchanged', async () => {
    const quiet = 'b6'.repeat(32);
    const loud = 'b7'.repeat(32);
    await store.set(record(quiet, { closeFailures: 3 }));
    const normal = await (await poll(quiet)).json();
    sendThrows = true;
    await store.set(record(loud, { closeFailures: 3 }));
    const broken = await (await poll(loud)).json();
    delete normal.orderId;
    delete broken.orderId;
    assert.deepEqual(broken, normal);
    const failed = lines.map((line) => JSON.parse(line)).filter((row) => row.event === 'alert_failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reason, 'TypeError');
  });

  it('the token never appears in a log line or an error', async () => {
    const { sendAlert } = await import('../obs/telegram.ts');
    const errors: unknown[] = [];
    mock.method(console, 'error', (...args: unknown[]) => errors.push(args));
    mock.method(console, 'log', (...args: unknown[]) => errors.push(args));
    sendThrows = true;
    await sendAlert('b8'.repeat(32), 'stuck');
    sendThrows = false;
    await sendAlert('b9'.repeat(32), 'stuck');
    assert.equal(sends[0]!.url.includes(TOKEN), true);
    const seen = JSON.stringify({ lines, errors });
    assert.equal(seen.includes(TOKEN), false);
    assert.equal(seen.includes('SENTINEL'), false);
  });
});
