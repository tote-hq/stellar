import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

import type { AdminStore, AdminNote } from '../admin/store.ts';
import type { Sql } from '../db.ts';
import type { CheckoutRecord } from '../checkout/store.ts';
import type { PoolAccount } from '../checkout/operator-pool.ts';
import type { SandboxJob } from '../checkout/sandbox.ts';

/**
 * AC-01…AC-08 and AC-11. The browser cases are e2e/operator-console.spec.ts.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.CHG_SESSION_SECRET = 'session-test-secret';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
env.SANDBOX_URL = 'https://sandbox.test';
env.SANDBOX_TOKEN = 'tok';
env.ARS_PER_USD = '1000';
delete env.DATABASE_URL;

const BUYER = Keypair.random().publicKey();
const FIELD = 'field-secret';
const CODE = '847291';
const TICKET = 'ticket-secret';

const jobs = new Map<string, SandboxJob>();
const notes: AdminNote[] = [];

const memoryAdmin: AdminStore = {
  async userByName() {
    return null;
  },
  async failureCount() {
    return 0;
  },
  async recordFailure() {
    return undefined;
  },
  async saveSession() {
    return undefined;
  },
  async sessionByHash() {
    return { adminId: 'op' };
  },
  async dropSession() {
    return undefined;
  },
  async notifications() {
    return notes.map((note) => ({ ...note }));
  },
  async notificationPage() {
    return { notes: notes.map((note) => ({ ...note })), unread: 0, more: false };
  },
  async markRead() {
    return undefined;
  },
  async openPrompt() {
    return 'ok';
  },
  async pendingPrompt() {
    return null;
  },
  async answerPrompt() {
    return false;
  },
  async cancelAgentPrompt() {
    return undefined;
  },
  async notifyOnce(kind, orderId, body) {
    const unread = notes.some((note) => note.kind === kind && note.readAt === null && note.orderId === orderId);
    if (unread) return;
    notes.push({
      id: `n-${notes.length + 1}`,
      kind,
      orderId,
      body,
      createdAt: new Date().toISOString(),
      readAt: null,
    });
  },
};

function account(over: Partial<PoolAccount> & Pick<PoolAccount, 'id' | 'status'>): PoolAccount {
  return {
    chain: over.id.startsWith('dia-') ? 'dia' : 'coto',
    currentOrder: null,
    pausedReason: null,
    lockedAt: null,
    spentOn: null,
    spentCentavos: 0,
    ...over,
  };
}

function record(over: Partial<CheckoutRecord> & Pick<CheckoutRecord, 'orderId'>): CheckoutRecord {
  return {
    buyer: BUYER,
    amount: '1',
    amountCents: 1,
    basketHash: 'bb'.repeat(32),
    arsPerUsd: 1000,
    totalDisplay: '1',
    retailer: 'coto',
    lines: [],
    handoffUrl: null,
    createdAt: Date.now(),
    checkoutKind: 'coto_real_v1',
    fulfillment: 'pickup',
    city: 'CABA',
    fulfillmentMode: { mode: 'operator' },
    mode: 'live',
    ...over,
  };
}

function job(id: string, over: Partial<SandboxJob> = {}): SandboxJob {
  return {
    job_id: id,
    status: 'running',
    phase: 'needs_human',
    ...over,
  };
}

describe('operator console', () => {
  let getChallenges: (req: Request) => Promise<Response>;
  let postMode: (req: Request) => Promise<Response>;
  let adminCookie: string;
  let store: { get: (id: string) => Promise<CheckoutRecord | undefined>; set: (rec: CheckoutRecord) => Promise<void> };

  before(async () => {
    const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-console' },
      'test-only-admin-secret',
    );
    assert.ok(token);
    adminCookie = `${ADMIN_COOKIE}=${token}`;
    __setAdminStoreForTests(memoryAdmin);
    store = (await import('../checkout/store.ts')).checkoutStore();
    getChallenges = (await import('../../app/api/admin/challenges/route.ts')).GET;
    postMode = (await import('../../app/api/admin/checkout/route.ts')).POST;
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      const match = url.match(/\/jobs\/([^/?]+)$/);
      if (match) {
        const found = jobs.get(decodeURIComponent(match[1] ?? ''));
        if (!found) return new Response('missing', { status: 404 });
        return Response.json(found);
      }
      return new Response('missing', { status: 404 });
    });
  });

  beforeEach(async () => {
    const { __resetOperatorPoolForTests } = await import('../checkout/operator-pool.ts');
    const { __setConfigForTests } = await import('../config.ts');
    __resetOperatorPoolForTests();
    __setConfigForTests(null);
    notes.length = 0;
    jobs.clear();
  });

  after(async () => {
    const { __resetOperatorPoolForTests } = await import('../checkout/operator-pool.ts');
    const { __setConfigForTests } = await import('../config.ts');
    const { __setCotoRealStartForTests } = await import('../checkout/coto-real-start.ts');
    const { resetDb } = await import('../db.ts');
    __resetOperatorPoolForTests();
    __setConfigForTests(null);
    __setCotoRealStartForTests(null);
    resetDb();
    mock.restoreAll();
  });

  function authed(path: string, init?: RequestInit): Request {
    const headers = new Headers(init?.headers);
    headers.set('cookie', adminCookie);
    return new Request(`https://admin.changuito.me${path}`, { ...init, headers });
  }

  async function seedBusy(id: string, orderId: string, running: SandboxJob) {
    const { __seedOperatorAccountForTests } = await import('../checkout/operator-pool.ts');
    __seedOperatorAccountForTests(account({ id, status: 'busy', currentOrder: orderId, lockedAt: Date.now() }));
    jobs.set(running.job_id, running);
    await store.set(record({ orderId, jobId: running.job_id, operatorAccountId: id }));
  }

  it('AC-01 rejects a challenge list with no admin session', async () => {
    const res = await getChallenges(new Request('https://admin.changuito.me/api/admin/challenges'));
    assert.equal(res.status, 401);
  });

  it('AC-02 lists operator challenges by deadline and leaves the question out', async () => {
    await seedBusy('coto-a', 'a1'.repeat(32), job('job-a', {
      challenge: {
        id: 'ch-a',
        kind: 'otp',
        audience: 'operator',
        expires_at: 200,
        label: 'Código',
        field_ref: FIELD,
      },
    }));
    await seedBusy('coto-b', 'b2'.repeat(32), job('job-b', {
      challenge: { id: 'ch-b', kind: 'captcha', audience: 'operator', expires_at: 100, label: 'Verificación' },
    }));
    await seedBusy('dia-c', 'c3'.repeat(32), job('job-c', {
      challenge: { id: 'ch-c', kind: 'bank_push', audience: 'operator', expires_at: 300, label: 'Banco' },
    }));
    await seedBusy('coto-d', 'd4'.repeat(32), job('job-d', {
      phase: 'needs_shopper',
      challenge: { id: 'ch-q', kind: 'question', audience: 'shopper', expires_at: 50, label: '¿Sucursal?' },
    }));
    const res = await getChallenges(authed('/api/admin/challenges'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.challenges.length, 3);
    assert.deepEqual(body.challenges.map((item: { expires_at: number }) => item.expires_at), [100, 200, 300]);
    assert.equal(body.challenges.some((item: { kind: string }) => item.kind === 'question'), false);
  });

  it('AC-03 keeps the field, the code and the viewer ticket off the challenge JSON', async () => {
    const running = job('job-secret', {
      ticket: TICKET,
      viewerUrl: `https://viewer.example/${TICKET}`,
      adminViewerUrl: `https://admin.example/${TICKET}`,
      challenge: {
        id: 'ch-secret',
        kind: 'otp',
        audience: 'operator',
        expires_at: 100,
        label: 'Ingresá el código que te envió el banco.',
        field_ref: FIELD,
      },
    });
    (running.challenge as { code?: string }).code = CODE;
    await seedBusy('coto-1', 'e5'.repeat(32), running);
    const res = await getChallenges(authed('/api/admin/challenges'));
    const body = await res.json();
    const item = body.challenges[0];
    const text = JSON.stringify(item);
    assert.equal(Object.hasOwn(item, 'field_ref'), false);
    assert.equal(Object.hasOwn(item, 'code'), false);
    assert.equal(Object.hasOwn(item, 'ticket'), false);
    assert.equal(text.includes(FIELD), false);
    assert.equal(text.includes(CODE), false);
    assert.equal(text.includes(TICKET), false);
  });

  it('AC-04 notifies once when the same challenge is read twice', async () => {
    await seedBusy('coto-1', 'f6'.repeat(32), job('job-otp', {
      challenge: {
        id: 'ch-otp',
        kind: 'otp',
        audience: 'operator',
        expires_at: 500,
        label: 'Código',
        field_ref: FIELD,
      },
    }));
    (jobs.get('job-otp')?.challenge as { code?: string }).code = CODE;
    await getChallenges(authed('/api/admin/challenges'));
    await getChallenges(authed('/api/admin/challenges'));
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.kind, 'needs_human');
    assert.match(notes[0]?.body ?? '', /código SMS/);
    assert.equal((notes[0]?.body ?? '').includes(CODE), false);
    assert.equal((notes[0]?.body ?? '').includes(FIELD), false);
  });

  it('AC-05 refuses a mode change with a bad CSRF token and leaves the row', async () => {
    const { __setConfigForTests, getConfig } = await import('../config.ts');
    const checkout = {
      dia: { mode: 'self', flow: 'guided' },
      coto: { mode: 'operator' },
      caps: {
        dia: { per_order_centavos: 10, daily_centavos: 20 },
        coto: { per_order_centavos: 30, daily_centavos: 40 },
      },
    };
    __setConfigForTests({ checkout });
    const before = JSON.stringify((await getConfig()).checkout);
    const res = await postMode(authed('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'not-the-token' },
      body: JSON.stringify({ chain: 'coto', mode: 'off' }),
    }));
    assert.equal(res.status, 401);
    assert.equal(JSON.stringify((await getConfig()).checkout), before);
  });

  it('AC-06 sets Coto off without rewriting Día or the caps, and the queue follows OP-08', async () => {
    const { __setConfigForTests, getConfig } = await import('../config.ts');
    const { resetDb } = await import('../db.ts');
    const { __seedOperatorAccountForTests, acquire, readAccount } = await import('../checkout/operator-pool.ts');
    const { __setCotoRealStartForTests, advanceQueuedOperator } = await import('../checkout/coto-real-start.ts');
    const { postCotoRealQuote } = await import('../checkout/coto-real-http.ts');

    const checkout = {
      dia: { mode: 'dry_run', flow: 'guided' },
      coto: { mode: 'operator' },
      caps: {
        dia: { per_order_centavos: 11, daily_centavos: 22 },
        coto: { per_order_centavos: 33, daily_centavos: 44 },
      },
    };
    __setConfigForTests({ checkout });
    const queries: string[] = [];
    const sql = (strings: TemplateStringsArray) => {
      queries.push(strings.join('?'));
      return Promise.resolve([]);
    };
    (sql as { json?: (value: unknown) => unknown }).json = (value: unknown) => value;
    resetDb(sql as unknown as Sql);

    const inflight = '11'.repeat(32);
    const waiting = '22'.repeat(32);
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'busy',
      currentOrder: inflight,
      lockedAt: Date.now(),
    }));
    const queued = await acquire('coto', waiting, {
      reportedIds: ['coto-1'],
      deadlineMs: Date.now() + 2 * 3_600_000,
    });
    assert.equal(queued.kind, 'queued');
    await store.set(record({ orderId: inflight, jobId: 'job-inflight', operatorAccountId: 'coto-1' }));
    await store.set(record({
      orderId: waiting,
      operatorQueuedAt: Date.now(),
      operatorDeadlineMs: Date.now() + 2 * 3_600_000,
    }));

    const res = await postMode(authed('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-test' },
      body: JSON.stringify({ chain: 'coto', mode: 'off' }),
    }));
    assert.equal(res.status, 200);
    const stored = (await getConfig()).checkout as {
      dia: unknown;
      caps: unknown;
      coto: { mode: string };
    };
    assert.equal(stored.coto.mode, 'off');
    assert.equal(stored.dia, checkout.dia);
    assert.equal(stored.caps, checkout.caps);
    assert.equal(JSON.stringify(stored.dia), JSON.stringify(checkout.dia));
    assert.equal(JSON.stringify(stored.caps), JSON.stringify(checkout.caps));
    assert.match(queries[0] ?? '', /jsonb_set/);

    const refunds: string[] = [];
    const started: string[] = [];
    __setCotoRealStartForTests({
      readOrder: async () => ({
        buyer: BUYER,
        status: 'open',
        amount: 1n,
        basketHash: 'bb'.repeat(32),
      }),
      refund: async (orderId) => {
        refunds.push(orderId);
        return 'sig';
      },
      starter: async () => {
        started.push('started');
        return 'job-should-not-start';
      },
    });
    const waitingRec = await store.get(waiting);
    assert.ok(waitingRec);
    const advanced = await advanceQueuedOperator(waitingRec);
    assert.equal(advanced.status, 200);
    const advancedBody = await advanced.json();
    assert.equal(advancedBody.stage, 'refunded');
    assert.deepEqual(refunds, [waiting]);
    assert.deepEqual(started, []);
    const held = await readAccount('coto-1');
    assert.equal(held?.status, 'busy');
    assert.equal(held?.currentOrder, inflight);
    const inflightRec = await store.get(inflight);
    assert.equal(inflightRec?.jobId, 'job-inflight');
    assert.equal(inflightRec?.outcome, undefined);
    const quote = await postCotoRealQuote(BUYER, {} as never, {
      postalCode: '1425',
      city: 'CABA',
      fulfillment: 'pickup',
    });
    assert.equal(quote.status, 400);
  });

  it('AC-07 returns account status and the current order, and no person', async () => {
    const { __seedOperatorAccountForTests } = await import('../checkout/operator-pool.ts');
    const orderId = '77'.repeat(32);
    __seedOperatorAccountForTests(account({ id: 'coto-free', status: 'free' }));
    __seedOperatorAccountForTests(account({
      id: 'coto-busy',
      status: 'busy',
      currentOrder: orderId,
      lockedAt: Date.now(),
    }));
    __seedOperatorAccountForTests(account({ id: 'dia-paused', status: 'paused', pausedReason: 'unknown_outcome' }));
    const res = await getChallenges(authed('/api/admin/challenges'));
    const body = await res.json();
    const rows = body.accounts as { id: string; status: string; currentOrder: string | null }[];
    assert.deepEqual(
      rows.map((row) => row.status).sort(),
      ['busy', 'free', 'paused'],
    );
    assert.equal(rows.find((row) => row.id === 'coto-busy')?.currentOrder, orderId);
    const names = new Set<string>();
    const walk = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        names.add(key);
        walk(child);
      }
    };
    walk(body.accounts);
    for (const key of ['user', 'username', 'password', 'email', 'name']) {
      assert.equal(names.has(key), false, key);
    }
    assert.equal(JSON.stringify(body.accounts).includes('María'), false);
  });

  it('AC-08 reports today\'s spend and the checkout caps per chain', async () => {
    const { __seedOperatorAccountForTests, spendDay } = await import('../checkout/operator-pool.ts');
    const { __setConfigForTests } = await import('../config.ts');
    const now = Date.now();
    __setConfigForTests({
      checkout: {
        dia: { mode: 'operator' },
        coto: { mode: 'operator' },
        caps: {
          dia: { per_order_centavos: 120_000, daily_centavos: 800_000 },
          coto: { per_order_centavos: 300_000, daily_centavos: 2_000_000 },
        },
      },
    });
    __seedOperatorAccountForTests(account({
      id: 'coto-1',
      status: 'free',
      spentOn: spendDay(now),
      spentCentavos: 150_000,
    }));
    __seedOperatorAccountForTests(account({
      id: 'dia-1',
      status: 'free',
      spentOn: spendDay(now),
      spentCentavos: 40_000,
    }));
    const res = await getChallenges(authed('/api/admin/challenges'));
    const body = await res.json();
    assert.equal(body.caps.coto.spentCentavos, 150_000);
    assert.equal(body.caps.coto.dailyCentavos, 2_000_000);
    assert.equal(body.caps.coto.perOrderCentavos, 300_000);
    assert.equal(body.caps.dia.spentCentavos, 40_000);
    assert.equal(body.caps.dia.dailyCentavos, 800_000);
    assert.equal(body.caps.dia.perOrderCentavos, 120_000);
  });

  it('AC-11 creates one needs_human note from the console read, with no shopper poll', async () => {
    await seedBusy('coto-1', '88'.repeat(32), job('job-once', {
      challenge: { id: 'ch-once', kind: 'otp', audience: 'operator', expires_at: 900, label: 'Código' },
    }));
    const res = await getChallenges(authed('/api/admin/challenges'));
    assert.equal(res.status, 200);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.kind, 'needs_human');
    assert.match(notes[0]?.body ?? '', /código SMS/);
  });

  it('OC-09 returns lockedAt on a busy account and no code, ticket or viewer URL', async () => {
    const orderId = '99'.repeat(32);
    await seedBusy('coto-1', orderId, job('job-lock', {
      challenge: { id: 'ch-lock', kind: 'otp', audience: 'operator', expires_at: 900, label: 'Código' },
    }));
    const running = jobs.get('job-lock');
    (running?.challenge as { code?: string; ticket?: string; viewerUrl?: string }).code = CODE;
    (running?.challenge as { ticket?: string }).ticket = TICKET;
    (running?.challenge as { viewerUrl?: string }).viewerUrl = `https://viewer.example/${TICKET}`;
    const res = await getChallenges(authed('/api/admin/challenges'));
    const body = await res.json();
    const row = (body.accounts as { id: string; lockedAt: number | null }[]).find((item) => item.id === 'coto-1');
    assert.equal(typeof row?.lockedAt, 'number');
    const text = JSON.stringify(body);
    assert.equal(text.includes(CODE), false);
    assert.equal(text.includes(TICKET), false);
    assert.equal(text.includes('viewer'), false);
  });

  it('attaches each busy account job phase so the queue chip names it', async () => {
    const loginOrder = 'f6'.repeat(32);
    const payOrder = 'a7'.repeat(32);
    const humanOrder = 'b8'.repeat(32);
    await seedBusy('coto-login', loginOrder, job('job-login', { phase: 'login' }));
    await seedBusy('coto-pay', payOrder, job('job-pay', { phase: 'payment' }));
    await seedBusy('coto-human', humanOrder, job('job-human', {
      phase: 'needs_human',
      challenge: { id: 'ch-phase', kind: 'otp', audience: 'operator', expires_at: 100, label: 'Código' },
    }));
    const res = await getChallenges(authed('/api/admin/challenges'));
    assert.equal(res.status, 200);
    const body = await res.json() as {
      accounts: { id: string; phase?: string; status: 'free' | 'busy' | 'paused' | 'off'; currentOrder: string | null; chain: 'dia' | 'coto'; lockedAt: number | null; pausedReason: string | null }[];
      challenges: { accountId: string; kind: string }[];
    };
    const phaseOf = (id: string) => body.accounts.find((row) => row.id === id)?.phase;
    assert.equal(phaseOf('coto-login'), 'login');
    assert.equal(phaseOf('coto-pay'), 'payment');
    assert.equal(phaseOf('coto-human'), 'needs_human');
    const { orderRows } = await import('../admin/operator-desk.ts');
    const rows = orderRows(body.accounts, body.challenges, []);
    const chip = (orderId: string) => rows.find((row) => row.orderId === orderId)?.chip;
    assert.equal(chip(loginOrder), 'Comprando · login');
    assert.equal(chip(payOrder), 'Pagando');
    assert.equal(chip(humanOrder), 'Esperando al operador');
  });

  it('opens the console document on the admin host', async () => {
    const { decideAdmin } = await import('../admin/gate.ts');
    const { signAdminCookie } = await import('../admin/cookie.ts');
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'c', jti: 'j' },
      'test-only-admin-secret',
    );
    const headers = { get: (name: string) => (name === 'cookie' ? `chg_admin=${token}` : null) };
    const page = await decideAdmin({ url: 'https://admin.changuito.me/console', method: 'GET', headers });
    assert.equal(page?.status, 200);
    assert.equal(page?.rewrite, '/admin-portal/console');
    const shopper = await decideAdmin({
      url: 'https://app.changuito.me/console',
      method: 'GET',
      headers: { get: (name: string) => (name === 'host' ? 'admin.changuito.me' : null) },
    });
    assert.equal(shopper, null);
    const dev = await decideAdmin({
      url: 'http://localhost:3124/console',
      method: 'GET',
      headers: {
        get: (name: string) => {
          if (name === 'host') return 'admin.localhost:3124';
          if (name === 'cookie') return `chg_admin=${token}`;
          return null;
        },
      },
      nodeEnv: 'development',
    });
    assert.equal(dev?.status, 200);
    assert.equal(dev?.rewrite, '/admin-portal/console');
  });

  it('busy row shows account and instance host', async () => {
    const { accountsPanel } = await import('../admin/operator-console.ts');
    const reported = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://one.example, https://two.example/v1',
      SANDBOX_TOKEN: 'tok',
    } as NodeJS.ProcessEnv;
    const previous = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://two.example/v1/accounts') return Response.json({ ids: ['coto-2'] });
      if (url.endsWith('/accounts')) return Response.json({ ids: [] });
      return previous(input);
    };
    try {
      const rows = await accountsPanel(
        [account({ id: 'coto-2', status: 'busy', currentOrder: 'ab'.repeat(32), lockedAt: 1_700_000_000_000 })],
        reported,
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.id, 'coto-2');
      assert.equal(rows[0]?.status, 'busy');
      assert.equal(rows[0]?.instance, 'two.example');
    } finally {
      globalThis.fetch = previous;
    }
  });

  it('an account no instance reports shows as down', async () => {
    const { accountsPanel } = await import('../admin/operator-console.ts');
    const reported = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://one.example',
      SANDBOX_TOKEN: 'tok',
    } as NodeJS.ProcessEnv;
    const previous = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://one.example/accounts') return Response.json({ ids: ['coto-1'] });
      if (url.endsWith('/accounts')) return Response.json({ ids: [] });
      return previous(input);
    };
    try {
      const rows = await accountsPanel([account({ id: 'coto-9', status: 'free' })], reported);
      assert.equal(rows[0]?.id, 'coto-9');
      assert.equal(rows[0]?.status, 'down');
      assert.equal(rows[0]?.instance, null);
    } finally {
      globalThis.fetch = previous;
    }
  });
});
