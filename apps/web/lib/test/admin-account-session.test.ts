import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';

import type { PoolAccount } from '../checkout/operator-pool.ts';

/**
 * Admin route for one account's Coto screen. The body is the session view
 * or a Spanish refusal, and the pool status comes back to what it was.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
env.SANDBOX_URLS = 'https://coto-1.example,https://coto-2.example';
env.SANDBOX_TOKEN = 'tok';
delete env.SANDBOX_URL;
delete env.DATABASE_URL;

const BUSY = 'La cuenta está ocupada.';

type Call = { url: string; method: string; authorization: string | null };
const calls: Call[] = [];
let nextStatus = 200;
let nextBody: unknown = { open: false, session: 'unknown', since: null };
const originalFetch = globalThis.fetch;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function sessionCalls(): Call[] {
  return calls.filter((call) => call.url.includes('/session'));
}

function seed(over: Partial<PoolAccount> & Pick<PoolAccount, 'id' | 'status'>): void {
  poolApi.__seedOperatorAccountForTests({
    chain: over.id.startsWith('dia-') ? 'dia' : 'coto',
    currentOrder: null,
    pausedReason: null,
    lockedAt: null,
    spentOn: null,
    spentCentavos: 0,
    ...over,
  });
}

let poolApi: typeof import('../checkout/operator-pool.ts');

beforeEach(async () => {
  poolApi = await import('../checkout/operator-pool.ts');
  poolApi.__resetOperatorPoolForTests();
  calls.length = 0;
  nextStatus = 200;
  nextBody = { open: true, session: 'out', since: 1 };
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const url = urlOf(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
    });
    if (url.endsWith('/accounts')) {
      const ids = url.startsWith('https://coto-2.example') ? ['coto-2'] : ['coto-1'];
      return new Response(JSON.stringify({ ids }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(nextBody), {
      status: nextStatus,
      headers: { 'content-type': 'application/json' },
    });
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  poolApi?.__resetOperatorPoolForTests();
});

async function session(jti: string): Promise<string> {
  const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
  const { __setAdminStoreForTests } = await import('../admin/store.ts');
  __setAdminStoreForTests({
    async sessionByHash() {
      return { adminId: 'op' };
    },
  } as never);
  const token = await signAdminCookie(
    { exp: Date.now() + 60_000, csrf: 'csrf-test', jti },
    'test-only-admin-secret',
  );
  assert.ok(token);
  return `${ADMIN_COOKIE}=${token}`;
}

function routeOf(id: string): string {
  return `https://admin.changuito.me/api/admin/accounts/${id}/session`;
}

describe('admin account session', () => {
  it('refuses an unauthenticated call', async () => {
    seed({ id: 'coto-1', status: 'free' });
    const { GET, POST, DELETE } = await import('../../app/api/admin/accounts/[id]/session/route.ts');
    const ctx = { params: Promise.resolve({ id: 'coto-1' }) };
    const get = await GET(new Request(routeOf('coto-1')), ctx);
    const post = await POST(new Request(routeOf('coto-1'), { method: 'POST' }), ctx);
    const del = await DELETE(new Request(routeOf('coto-1'), { method: 'DELETE' }), ctx);
    assert.equal(get.status, 401);
    assert.equal(post.status, 401);
    assert.equal(del.status, 401);
    assert.equal(get.headers.get('cache-control'), 'private, no-store');
    assert.equal(calls.length, 0);
    const row = await poolApi.readAccount('coto-1');
    assert.equal(row?.status, 'free');
  });

  it('pauses the account on POST and restores its previous status on DELETE', async () => {
    const cookie = await session('jti-account-screen');
    seed({ id: 'coto-1', status: 'free' });
    seed({ id: 'coto-2', status: 'paused', pausedReason: 'unknown_outcome' });
    const { POST, DELETE } = await import('../../app/api/admin/accounts/[id]/session/route.ts');
    const headers = { cookie, 'x-csrf-token': 'csrf-test' };

    nextBody = { open: true, session: 'out', since: 10, cookie: 'secret', ticket: 't' };
    const opened = await POST(new Request(routeOf('coto-1'), { method: 'POST', headers }), {
      params: Promise.resolve({ id: 'coto-1' }),
    });
    assert.equal(opened.status, 200);
    assert.deepEqual(await opened.json(), { open: true, session: 'out', since: 10 });
    const paused = await poolApi.readAccount('coto-1');
    assert.equal(paused?.status, 'paused');
    assert.equal(paused?.pausedReason?.startsWith('account_screen:'), true);
    assert.equal(sessionCalls()[0]?.method, 'POST');
    assert.equal(sessionCalls()[0]?.url, 'https://coto-1.example/accounts/coto-1/session');
    assert.equal(sessionCalls()[0]?.authorization, 'Bearer tok');

    nextBody = { open: false, session: 'unknown', since: null, url: 'https://sandbox.test/v?x=1' };
    const closed = await DELETE(new Request(routeOf('coto-1'), { method: 'DELETE', headers }), {
      params: Promise.resolve({ id: 'coto-1' }),
    });
    assert.equal(closed.status, 200);
    assert.deepEqual(await closed.json(), { open: false, session: 'unknown', since: null });
    const restored = await poolApi.readAccount('coto-1');
    assert.equal(restored?.status, 'free');
    assert.equal(restored?.pausedReason, null);
    assert.equal(sessionCalls()[1]?.method, 'DELETE');
    assert.equal(sessionCalls()[1]?.url, 'https://coto-1.example/accounts/coto-1/session');

    nextBody = { open: true, session: 'in', since: 11 };
    const openedPaused = await POST(new Request(routeOf('coto-2'), { method: 'POST', headers }), {
      params: Promise.resolve({ id: 'coto-2' }),
    });
    assert.equal(openedPaused.status, 200);
    const held = await poolApi.readAccount('coto-2');
    assert.equal(held?.status, 'paused');
    assert.equal(held?.pausedReason?.startsWith('account_screen:'), true);
    assert.equal(held?.pausedReason?.includes('unknown_outcome'), true);

    nextBody = { open: false, session: 'unknown', since: null, last: { session: 'in', at: 12, cookie: 'secret' } };
    const closedPaused = await DELETE(new Request(routeOf('coto-2'), { method: 'DELETE', headers }), {
      params: Promise.resolve({ id: 'coto-2' }),
    });
    assert.equal(closedPaused.status, 200);
    assert.deepEqual(await closedPaused.json(), { open: false, session: 'unknown', since: null, last: { session: 'in', at: 12 } });
    const back = await poolApi.readAccount('coto-2');
    assert.equal(back?.status, 'paused');
    assert.equal(back?.pausedReason, 'unknown_outcome');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('passes a sandbox 409 through with a Spanish message', async () => {
    const cookie = await session('jti-account-busy');
    seed({ id: 'coto-1', status: 'free' });
    nextStatus = 409;
    nextBody = { detail: 'account busy', cookie: 'secret', url: 'https://sandbox.test/v?ticket=1' };
    const { POST } = await import('../../app/api/admin/accounts/[id]/session/route.ts');
    const res = await POST(
      new Request(routeOf('coto-1'), {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': 'csrf-test' },
      }),
      { params: Promise.resolve({ id: 'coto-1' }) },
    );
    assert.equal(res.status, 409);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const text = await res.text();
    assert.equal(JSON.parse(text).message, BUSY);
    assert.equal(text.includes('account busy'), false);
    assert.equal(text.includes('cookie'), false);
    assert.equal(text.includes('ticket'), false);
    assert.equal(text.includes('http'), false);
    const row = await poolApi.readAccount('coto-1');
    assert.equal(row?.status, 'free');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('restores an account_screen pause when GET reports the screen closed', async () => {
    const cookie = await session('jti-account-idle');
    seed({ id: 'coto-1', status: 'free' });
    seed({ id: 'coto-2', status: 'paused', pausedReason: 'unknown_outcome' });
    const { POST, GET } = await import('../../app/api/admin/accounts/[id]/session/route.ts');
    const headers = { cookie, 'x-csrf-token': 'csrf-test' };

    nextBody = { open: true, session: 'out', since: 10 };
    const opened = await POST(new Request(routeOf('coto-1'), { method: 'POST', headers }), {
      params: Promise.resolve({ id: 'coto-1' }),
    });
    assert.equal(opened.status, 200);
    const held = await poolApi.readAccount('coto-1');
    assert.equal(held?.status, 'paused');
    assert.equal(held?.pausedReason?.startsWith('account_screen:'), true);

    const stillOpen = await GET(new Request(routeOf('coto-1'), { headers: { cookie } }), {
      params: Promise.resolve({ id: 'coto-1' }),
    });
    assert.equal(stillOpen.status, 200);
    const whileOpen = await poolApi.readAccount('coto-1');
    assert.equal(whileOpen?.status, 'paused');
    assert.equal(whileOpen?.pausedReason?.startsWith('account_screen:'), true);

    nextBody = { open: false, session: 'unknown', since: null, cookie: 'secret', url: 'https://sandbox.test/v?x=1' };
    const polled = await GET(new Request(routeOf('coto-1'), { headers: { cookie } }), {
      params: Promise.resolve({ id: 'coto-1' }),
    });
    assert.equal(polled.status, 200);
    const text = await polled.text();
    assert.deepEqual(JSON.parse(text), { open: false, session: 'unknown', since: null });
    assert.equal(text.includes('cookie'), false);
    assert.equal(text.includes('http'), false);
    const restored = await poolApi.readAccount('coto-1');
    assert.equal(restored?.status, 'free');
    assert.equal(restored?.pausedReason, null);

    const other = await GET(new Request(routeOf('coto-2'), { headers: { cookie } }), {
      params: Promise.resolve({ id: 'coto-2' }),
    });
    assert.equal(other.status, 200);
    const kept = await poolApi.readAccount('coto-2');
    assert.equal(kept?.status, 'paused');
    assert.equal(kept?.pausedReason, 'unknown_outcome');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('GET returns open, session and since only', async () => {
    const cookie = await session('jti-account-read');
    seed({ id: 'coto-1', status: 'free' });
    nextStatus = 200;
    nextBody = {
      open: true,
      session: 'in',
      since: 42,
      cookie: 'secret',
      ticket: 't',
      url: 'https://sandbox.test/viewer?job=1',
    };
    const { GET } = await import('../../app/api/admin/accounts/[id]/session/route.ts');
    const res = await GET(new Request(routeOf('coto-1'), { headers: { cookie } }), {
      params: Promise.resolve({ id: 'coto-1' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { open: true, session: 'in', since: 42 });
    assert.equal(Object.keys(JSON.parse(text)).length, 3);
    assert.equal(text.includes('cookie'), false);
    assert.equal(text.includes('ticket'), false);
    assert.equal(text.includes('http'), false);
    assert.equal(sessionCalls()[0]?.method, 'GET');
    assert.equal(sessionCalls()[0]?.url, 'https://coto-1.example/accounts/coto-1/session');
    const row = await poolApi.readAccount('coto-1');
    assert.equal(row?.status, 'free');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('account screen opens on the account\'s instance', async () => {
    const cookie = await session('jti-account-instance');
    seed({ id: 'coto-2', status: 'free' });
    const { POST } = await import('../../app/api/admin/accounts/[id]/session/route.ts');
    const opened = await POST(new Request(routeOf('coto-2'), {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': 'csrf-test' },
    }), { params: Promise.resolve({ id: 'coto-2' }) });
    assert.equal(opened.status, 200);
    const screen = sessionCalls();
    assert.equal(screen.length, 1);
    assert.equal(screen[0]?.method, 'POST');
    assert.equal(screen[0]?.url, 'https://coto-2.example/accounts/coto-2/session');
    assert.equal(calls.some((call) => call.url.startsWith('https://coto-1.example') && call.url.includes('/session')), false);
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });
});
