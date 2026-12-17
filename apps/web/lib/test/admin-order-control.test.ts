import assert from 'node:assert/strict';
import { after, describe, it, mock } from 'node:test';

import type { CheckoutRecord } from '../checkout/store.ts';
import type { ControlResult, SandboxJob } from '../checkout/sandbox.ts';

/**
 * Admin control of the Coto operator browser. The route returns who has
 * control, and never the job, the ticket, or a URL.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
env.SANDBOX_URL = 'https://sandbox.test';
env.SANDBOX_TOKEN = 'tok';
delete env.DATABASE_URL;

const ORDER = 'c4'.repeat(32);
const JOB = 'job-control';

const state: {
  job: SandboxJob | null;
  readError: Error | null;
  controlResult: ControlResult | null;
  controlError: Error | null;
  reads: string[];
  controls: { jobId: string; to: string; stamp: string | undefined }[];
  finishes: { jobId: string; number: string; stamp: string | undefined }[];
} = {
  job: null,
  readError: null,
  controlResult: null,
  controlError: null,
  reads: [],
  controls: [],
  finishes: [],
};

mock.module(new URL('../checkout/sandbox.ts', import.meta.url).href, {
  namedExports: {
    async readJob(id: string) {
      state.reads.push(id);
      if (state.readError) throw state.readError;
      if (!state.job) throw new Error('missing job');
      return state.job;
    },
    async finishJob(jobId: string, number: string, _env: NodeJS.ProcessEnv, stamp?: string) {
      state.finishes.push({ jobId, number, stamp });
      return 'accepted';
    },
    async setControl(jobId: string, to: string, _env: NodeJS.ProcessEnv, stamp?: string) {
      state.controls.push({ jobId, to, stamp });
      if (state.controlError) throw state.controlError;
      if (!state.controlResult) throw new Error('missing control result');
      return state.controlResult;
    },
  },
});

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

function job(): SandboxJob {
  return {
    job_id: JOB,
    status: 'running',
    phase: 'shop',
    control: 'agent',
    since: 1_700_000_000_000,
    holder: 'abcdef012345',
    step: 'checkout',
    finish: 'not_found',
    limit_centavos: 347_400,
    ticket: 'secret-ticket',
    viewerUrl: 'https://sandbox.test/viewer/?job=job-control',
    adminViewerUrl: 'https://sandbox.test/viewer/?job=job-control',
  };
}

describe('admin order control', () => {
  after(() => {
    mock.restoreAll();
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

  it('refuses a GET without an admin session', async () => {
    const { GET } = await import('../../app/api/admin/orders/[id]/control/route.ts');
    const res = await GET(new Request('https://admin.changuito.me/api/admin/orders/x/control'), {
      params: Promise.resolve({ id: 'x' }),
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  });

  it('returns control, phase, since and whose control it is, and nothing else', async () => {
    const cookie = await session('jti-control-get');
    const { checkoutStore } = await import('../checkout/store.ts');
    await checkoutStore().set(record());
    state.job = job();
    state.readError = null;
    state.reads.length = 0;
    const { GET } = await import('../../app/api/admin/orders/[id]/control/route.ts');
    const res = await GET(new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/control`, { headers: { cookie } }), {
      params: Promise.resolve({ id: ORDER }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const text = await res.text();
    assert.equal(text.includes('ticket'), false);
    assert.equal(text.includes('url'), false);
    assert.equal(text.includes('viewer'), false);
    assert.deepEqual(JSON.parse(text), { control: 'agent', phase: 'shop', since: 1_700_000_000_000, mine: false, step: 'checkout', finish: 'not_found', limitCentavos: 347_400 });
    assert.equal(text.includes('abcdef012345'), false);
    assert.deepEqual(state.reads, [JOB]);
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('refuses a POST without the CSRF token', async () => {
    const cookie = await session('jti-control-csrf');
    const { POST } = await import('../../app/api/admin/orders/[id]/control/route.ts');
    const res = await POST(
      new Request('https://admin.changuito.me/api/admin/orders/x/control', {
        method: 'POST',
        headers: { cookie },
        body: JSON.stringify({ to: 'human' }),
      }),
      { params: Promise.resolve({ id: 'x' }) },
    );
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('rejects a target that is not human or agent', async () => {
    const cookie = await session('jti-control-robot');
    state.controls.length = 0;
    const { POST } = await import('../../app/api/admin/orders/[id]/control/route.ts');
    const res = await POST(
      new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/control`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': 'csrf-test' },
        body: JSON.stringify({ to: 'robot' }),
      }),
      { params: Promise.resolve({ id: ORDER }) },
    );
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(state.controls.length, 0);
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('hands the browser to a person and returns the worker result', async () => {
    const cookie = await session('jti-control-human');
    const { checkoutStore } = await import('../checkout/store.ts');
    await checkoutStore().set(record());
    const result: ControlResult = {
      result: 'accepted',
      control: 'human',
      phase: 'needs_human',
      since: 1_700_000_000_042,
      holder: (await (await import('../admin/cookie.ts')).tokenHash('jti-control-human')).slice(0, 12),
    };
    state.controlResult = result;
    state.controlError = null;
    state.controls.length = 0;
    const { POST } = await import('../../app/api/admin/orders/[id]/control/route.ts');
    const res = await POST(
      new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/control`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': 'csrf-test' },
        body: JSON.stringify({ to: 'human' }),
      }),
      { params: Promise.resolve({ id: ORDER }) },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const { holder: _holder, ...shown } = result;
    assert.deepEqual(await res.json(), { ...shown, mine: true });
    assert.equal(state.controls.length, 1);
    assert.equal(state.controls[0]?.jobId, JOB);
    assert.equal(state.controls[0]?.to, 'human');
    const { tokenHash } = await import('../admin/cookie.ts');
    const stamp = (await tokenHash('jti-control-human')).slice(0, 12);
    assert.match(stamp, /^[0-9a-f]{12}$/);
    assert.equal(state.controls[0]?.stamp, stamp);
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('MF-06 sends a typed order number only with a session, a CSRF token and valid digits', async () => {
    const cookie = await session('jti-finish');
    const { checkoutStore } = await import('../checkout/store.ts');
    await checkoutStore().set(record());
    const { POST } = await import('../../app/api/admin/orders/[id]/finish/route.ts');
    const send = (headers: Record<string, string>, orderNumber: unknown) =>
      POST(
        new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/finish`, {
          method: 'POST', headers, body: JSON.stringify({ orderNumber }),
        }),
        { params: Promise.resolve({ id: ORDER }) },
      );
    const ok = { cookie, 'x-csrf-token': 'csrf-test' };
    assert.equal((await send({}, '12345678')).status, 401);
    assert.equal((await send({ cookie }, '12345678')).status, 401);
    assert.equal((await send(ok, '12a')).status, 400);
    assert.deepEqual(state.finishes, []);
    const res = await send(ok, '12.345.678');
    assert.deepEqual(await res.json(), { result: 'accepted' });
    const { tokenHash } = await import('../admin/cookie.ts');
    assert.deepEqual(state.finishes, [{ jobId: JOB, number: '12345678', stamp: (await tokenHash('jti-finish')).slice(0, 12) }]);
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });

  it('turns a sandbox error into 503 rejected', async () => {
    const cookie = await session('jti-control-down');
    const { checkoutStore } = await import('../checkout/store.ts');
    await checkoutStore().set(record());
    state.controlError = new Error('sandbox answered 500');
    state.controls.length = 0;
    const { GET, POST } = await import('../../app/api/admin/orders/[id]/control/route.ts');
    const post = await POST(
      new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/control`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': 'csrf-test' },
        body: JSON.stringify({ to: 'human' }),
      }),
      { params: Promise.resolve({ id: ORDER }) },
    );
    assert.equal(post.status, 503);
    assert.equal(post.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await post.json(), { result: 'rejected' });

    state.readError = new Error('sandbox answered 500');
    const get = await GET(
      new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/control`, { headers: { cookie } }),
      { params: Promise.resolve({ id: ORDER }) },
    );
    assert.equal(get.status, 503);
    assert.equal(get.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await get.json(), { result: 'rejected' });
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    __setAdminStoreForTests(null);
  });
});
