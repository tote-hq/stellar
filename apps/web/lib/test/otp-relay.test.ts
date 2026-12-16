import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import type { AdminStore } from '../admin/store.ts';
import type { CheckoutRecord } from '../checkout/store.ts';
import type { SandboxJob } from '../checkout/sandbox.ts';

/**
 * RL-07…RL-09, RL-11 and RL-12. The worker cases live in
 * services/sandbox/test_otp_relay.py.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.CHG_SESSION_SECRET = 'session-test-secret';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
env.SANDBOX_URL = 'https://sandbox.test';
env.SANDBOX_TOKEN = 'tok';
delete env.DATABASE_URL;

const ORDER = 'a1'.repeat(32);
const JOB = 'job-a';
const CODE = '847291';
const CHALLENGE = 'ch-otp';

const analyticsSpy: unknown[][] = [];
mock.module(new URL('../analytics.ts', import.meta.url).href, {
  namedExports: {
    ANALYTICS_IDS: {},
    analyticsConfigured: () => false,
    track: (...args: unknown[]) => {
      analyticsSpy.push(args);
    },
    flushAnalytics: () => undefined,
    trackLoginStart: () => undefined,
    sanitizeProps: (props: unknown) => props,
    errorCode: () => 'unknown',
    emitAnalytics: () => undefined,
    matchAnalyticsId: () => '',
    readAnalyticsIds: () => ({}),
  },
});

const adminCalls: { method: string; args: unknown[] }[] = [];
const prompts: unknown[] = [];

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
    return [];
  },
  async notificationPage() {
    return { notes: [], unread: 0, more: false };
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
  async notifyOnce() {
    return undefined;
  },
};

function recording(store: AdminStore): AdminStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        adminCalls.push({ method: String(prop), args });
        return (value as (...inner: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

const jobs = new Map<string, SandboxJob>();
const urls: string[] = [];
const relayBodies: { challenge_id?: string; code?: string }[] = [];

function record(over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return {
    orderId: ORDER,
    buyer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    amount: '10000000',
    amountCents: 1000,
    basketHash: 'ab'.repeat(32),
    arsPerUsd: 1000,
    totalDisplay: '$10.00',
    retailer: 'coto',
    lines: [],
    handoffUrl: null,
    createdAt: Date.now(),
    jobId: JOB,
    openSig: 'cd'.repeat(32),
    checkoutKind: 'coto_real_v1',
    mode: 'live',
    startedAt: Date.now(),
    ...over,
  };
}

function otpJob(over: Partial<SandboxJob> = {}): SandboxJob {
  return {
    job_id: JOB,
    status: 'running',
    phase: 'needs_human',
    challenge: {
      id: CHALLENGE,
      kind: 'otp',
      audience: 'operator',
      expires_at: 9_000_000_000_000,
      label: 'Ingresá el código que te envió el banco.',
    },
    ...over,
  };
}

describe('operator one-time code relay', () => {
  let post: (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
  let store: { get: (id: string) => Promise<CheckoutRecord | undefined>; set: (rec: CheckoutRecord) => Promise<void> };
  let adminCookie: string;
  const logs: string[] = [];
  let consoleLog: typeof console.log;
  let consoleInfo: typeof console.info;
  let consoleWarn: typeof console.warn;
  let consoleError: typeof console.error;
  let consoleDebug: typeof console.debug;

  before(async () => {
    const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-otp' },
      'test-only-admin-secret',
    );
    assert.ok(token);
    adminCookie = `${ADMIN_COOKIE}=${token}`;
    __setAdminStoreForTests(recording(memoryAdmin));
    store = (await import('../checkout/store.ts')).checkoutStore();
    post = (await import('../../app/api/admin/orders/[id]/challenge/route.ts')).POST;
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      if (url.endsWith('/challenge')) {
        relayBodies.push(JSON.parse(String(init?.body ?? '{}')) as { challenge_id?: string; code?: string });
        return Response.json({ result: 'accepted' });
      }
      const match = url.match(/\/jobs\/([^/?]+)$/);
      if (match) {
        const job = jobs.get(decodeURIComponent(match[1] ?? ''));
        if (!job) return new Response('missing', { status: 404 });
        return Response.json(job);
      }
      return new Response('missing', { status: 500 });
    });
  });

  beforeEach(async () => {
    adminCalls.length = 0;
    prompts.length = 0;
    urls.length = 0;
    relayBodies.length = 0;
    analyticsSpy.length = 0;
    jobs.clear();
    logs.length = 0;
    consoleLog = console.log;
    consoleInfo = console.info;
    consoleWarn = console.warn;
    consoleError = console.error;
    consoleDebug = console.debug;
    const spy = (...args: unknown[]) => {
      logs.push(args.map((part) => String(part)).join(' '));
    };
    console.log = spy;
    console.info = spy;
    console.warn = spy;
    console.error = spy;
    console.debug = spy;
    await store.set(record());
  });

  after(async () => {
    console.log = consoleLog;
    console.info = consoleInfo;
    console.warn = consoleWarn;
    console.error = consoleError;
    console.debug = consoleDebug;
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
    mock.restoreAll();
  });

  function send(code: string, extra: { cookie?: string; csrf?: string; challengeId?: string } = {}) {
    return post(
      new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/challenge`, {
        method: 'POST',
        headers: {
          ...(extra.cookie === undefined ? { cookie: adminCookie } : extra.cookie ? { cookie: extra.cookie } : {}),
          'content-type': 'application/json',
          ...(extra.csrf === undefined ? { 'x-csrf-token': 'csrf-test' } : extra.csrf ? { 'x-csrf-token': extra.csrf } : {}),
        },
        body: JSON.stringify({ challengeId: extra.challengeId ?? CHALLENGE, code }),
      }),
      { params: Promise.resolve({ id: ORDER }) },
    );
  }

  function relayCalled(): boolean {
    return urls.some((url) => url.endsWith('/challenge'));
  }

  it('RL-07 returns 400 when the job has no open challenge and does not relay', async () => {
    jobs.set(JOB, { job_id: JOB, status: 'running', phase: 'payment' });
    const res = await send(CODE);
    assert.equal(res.status, 400);
    assert.equal(relayCalled(), false);
    assert.ok(urls.some((url) => url.endsWith(`/jobs/${JOB}`)));
  });

  it('RL-08 returns 400 for a shopper question and does not relay', async () => {
    jobs.set(JOB, otpJob({
      phase: 'needs_shopper',
      challenge: {
        id: CHALLENGE,
        kind: 'question',
        audience: 'shopper',
        expires_at: 9_000_000_000_000,
        label: '¿En qué sucursal retirás?',
      },
    }));
    const res = await send(CODE);
    assert.equal(res.status, 400);
    assert.equal(relayCalled(), false);
  });

  it('RL-09 rejects a code that is not 4 to 8 digits and does not call the worker', async () => {
    jobs.set(JOB, otpJob());
    for (const code of ['abc', '123', '123456789']) {
      urls.length = 0;
      const res = await send(code);
      assert.equal(res.status, 400, code);
      assert.equal(urls.length, 0, code);
    }
  });

  it('RL-11 returns 401 without an admin session or with a bad CSRF token', async () => {
    jobs.set(JOB, otpJob());
    const anonymous = await send(CODE, { cookie: '' });
    assert.equal(anonymous.status, 401);
    const forged = await send(CODE, { csrf: 'nope' });
    assert.equal(forged.status, 401);
    assert.equal(urls.length, 0);
  });

  it('RL-12 relays once and the code stays out of the response, the order, the admin store, the console and analytics', async () => {
    jobs.set(JOB, otpJob());
    const res = await send(CODE);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { result: 'accepted' });
    assert.deepEqual(relayBodies, [{ challenge_id: CHALLENGE, code: CODE }]);
    const forbidden = [
      text,
      JSON.stringify(await store.get(ORDER)),
      JSON.stringify(adminCalls),
      JSON.stringify(prompts),
      logs.join('\n'),
      JSON.stringify(analyticsSpy),
    ].join('\n');
    assert.equal(forbidden.includes(CODE), false);
  });
});
