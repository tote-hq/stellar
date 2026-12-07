import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, describe, it, mock } from 'node:test';

import type { CheckoutRecord } from '../checkout/store.ts';
import type { ChallengeKind, SandboxJob } from '../checkout/sandbox.ts';

/**
 * Admin Continuar. The route resumes a screen challenge and never returns
 * the job, the ticket, or the viewer URL.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
env.SANDBOX_URL = 'https://sandbox.test';
env.SANDBOX_TOKEN = 'tok';
delete env.DATABASE_URL;

const ORDER = 'c3'.repeat(32);
const JOB = 'job-resume';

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
    checkoutKind: 'coto_real_v1',
    mode: 'live',
    ...over,
  };
}

function job(kind: ChallengeKind, phase: SandboxJob['phase'] = 'needs_human'): SandboxJob {
  return {
    job_id: JOB,
    status: 'running',
    phase,
    challenge: {
      id: 'ch-screen',
      kind,
      audience: 'operator',
      expires_at: 9_000_000_000_000,
      label: 'Hace falta una persona para continuar el pago.',
    },
    ticket: 'secret-ticket',
    viewerUrl: 'https://sandbox.test/viewer/?job=job-resume',
    adminViewerUrl: 'https://sandbox.test/viewer/?job=job-resume',
  };
}

describe('admin order resume', () => {
  const resumeCalls: { url: string; authorization: string }[] = [];
  let post: (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
  let cookie: string;

  after(() => {
    mock.restoreAll();
  });

  it('refuses a request without an admin session', async () => {
    const { POST } = await import('../../app/api/admin/orders/[id]/resume/route.ts');
    const res = await POST(new Request('https://admin.changuito.me/api/admin/orders/x/resume', { method: 'POST' }), {
      params: Promise.resolve({ id: 'x' }),
    });
    assert.equal(res.status, 401);
  });

  it('refuses a request without the CSRF token', async () => {
    const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests({
      async sessionByHash() {
        return { adminId: 'op' };
      },
    } as never);
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-resume' },
      'test-only-admin-secret',
    );
    assert.ok(token);
    const { POST } = await import('../../app/api/admin/orders/[id]/resume/route.ts');
    const res = await POST(
      new Request('https://admin.changuito.me/api/admin/orders/x/resume', {
        method: 'POST',
        headers: { cookie: `${ADMIN_COOKIE}=${token}` },
      }),
      { params: Promise.resolve({ id: 'x' }) },
    );
    assert.equal(res.status, 401);
    __setAdminStoreForTests(null);
  });

  it('rejects a job that is not waiting on a screen, and does not call the sandbox resume', async () => {
    const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const { checkoutStore } = await import('../checkout/store.ts');
    __setAdminStoreForTests({
      async sessionByHash() {
        return { adminId: 'op' };
      },
    } as never);
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-resume-2' },
      'test-only-admin-secret',
    );
    assert.ok(token);
    cookie = `${ADMIN_COOKIE}=${token}`;
    let current = job('otp', 'payment');
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      if (new URL(url).pathname.endsWith('/resume')) {
        resumeCalls.push({ url, authorization: headers.get('authorization') ?? '' });
        return Response.json({ result: 'accepted', ticket: 'secret-ticket', url: 'https://sandbox.test/viewer' });
      }
      return Response.json(current);
    });
    post = (await import('../../app/api/admin/orders/[id]/resume/route.ts')).POST;
    const ask = () =>
      post(
        new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/resume`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': 'csrf-test' },
        }),
        { params: Promise.resolve({ id: ORDER }) },
      );

    await checkoutStore().set(record());
    current = job('captcha', 'payment');
    const notWaiting = await ask();
    assert.equal(notWaiting.status, 200);
    assert.deepEqual(await notWaiting.json(), { result: 'rejected' });
    assert.equal(resumeCalls.length, 0);

    current = job('otp');
    const otp = await ask();
    assert.equal(otp.status, 200);
    assert.deepEqual(await otp.json(), { result: 'rejected' });
    assert.equal(resumeCalls.length, 0);
    __setAdminStoreForTests(null);
  });

  it('resumes a screen challenge once and answers accepted without the ticket or the viewer', async () => {
    const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const { checkoutStore } = await import('../checkout/store.ts');
    __setAdminStoreForTests({
      async sessionByHash() {
        return { adminId: 'op' };
      },
    } as never);
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-resume-3' },
      'test-only-admin-secret',
    );
    assert.ok(token);
    cookie = `${ADMIN_COOKIE}=${token}`;
    resumeCalls.length = 0;
    const current = job('unknown');
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      if (new URL(url).pathname.endsWith('/resume')) {
        resumeCalls.push({ url, authorization: headers.get('authorization') ?? '' });
        return Response.json({
          result: 'accepted',
          ticket: 'secret-ticket',
          url: 'https://sandbox.test/viewer/?job=job-resume',
          viewerUrl: 'https://sandbox.test/viewer/?job=job-resume',
        });
      }
      return Response.json(current);
    });
    post = (await import('../../app/api/admin/orders/[id]/resume/route.ts')).POST;
    await checkoutStore().set(record());
    const res = await post(
      new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/resume`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': 'csrf-test' },
      }),
      { params: Promise.resolve({ id: ORDER }) },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const text = await res.text();
    assert.equal(text.includes('ticket'), false);
    assert.equal(text.includes('url'), false);
    assert.equal(text.includes('viewer'), false);
    assert.deepEqual(JSON.parse(text), { result: 'accepted' });
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0]?.authorization, 'Bearer tok');
    const called = new URL(resumeCalls[0]?.url ?? '');
    assert.equal(called.pathname, `/jobs/${JOB}/resume`);
    const { tokenHash } = await import('../admin/cookie.ts');
    assert.equal(called.searchParams.get('admin'), (await tokenHash('jti-resume-3')).slice(0, 12));
    __setAdminStoreForTests(null);
  });

  it('puts Continuar on the order page and on a screen challenge', () => {
    const order = readFileSync(new URL('../../app/admin-portal/orders/[id]/page.tsx', import.meta.url), 'utf8');
    const consolePage = readFileSync(new URL('../../app/admin-portal/console/page.tsx', import.meta.url), 'utf8');
    assert.match(order, /data-testid="admin-resume"/);
    assert.match(order, /Continuar/);
    assert.match(order, /Listo, el agente sigue\./);
    assert.match(order, /No había nada para continuar\./);
    assert.match(order, /minHeight: 44/);
    assert.match(consolePage, /data-testid="operator-challenge-resume"/);
    assert.match(consolePage, /Continuar/);
    assert.match(consolePage, /minHeight: 44/);
    const openAt = consolePage.indexOf('Abrir navegador');
    const resumeAt = consolePage.indexOf('operator-challenge-resume');
    assert.ok(openAt >= 0 && resumeAt > openAt);
  });
});
