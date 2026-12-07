import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type { Sql } from '../db.ts';

/**
 * POST /api/admin/checkout for the operator wait, and the challenges payload.
 */

const env = process.env as Record<string, string | undefined>;
delete env.DATABASE_URL;
delete env.DIRECT_URL;
delete env.SANDBOX_URL;
env.NODE_ENV = 'production';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';

describe('admin checkout operator wait', () => {
  let postCheckout: (req: Request) => Promise<Response>;
  let getChallenges: (req: Request) => Promise<Response>;
  let adminCookie: string;

  before(async () => {
    const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const token = await signAdminCookie(
      { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-wait' },
      'test-only-admin-secret',
    );
    assert.ok(token);
    adminCookie = `${ADMIN_COOKIE}=${token}`;
    __setAdminStoreForTests({
      async sessionByHash() {
        return { adminId: 'op' };
      },
      async notifyOnce() {
        return undefined;
      },
    } as never);
    postCheckout = (await import('../../app/api/admin/checkout/route.ts')).POST;
    getChallenges = (await import('../../app/api/admin/challenges/route.ts')).GET;
  });

  after(async () => {
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const { __setConfigForTests } = await import('../config.ts');
    const { resetDb } = await import('../db.ts');
    __setAdminStoreForTests(null);
    __setConfigForTests(null);
    resetDb();
  });

  function authed(path: string, init?: RequestInit): Request {
    const headers = new Headers(init?.headers);
    headers.set('cookie', adminCookie);
    return new Request(`https://admin.changuito.me${path}`, { ...init, headers });
  }

  function installSql() {
    const queries: string[] = [];
    const sql = (strings: TemplateStringsArray) => {
      queries.push(strings.join('?'));
      return Promise.resolve([]);
    };
    (sql as { json?: (value: unknown) => unknown }).json = (value: unknown) => value;
    return { queries, sql: sql as unknown as Sql };
  }

  it('without admin is 401 and without CSRF is 401', async () => {
    const { __setConfigForTests, getConfig } = await import('../config.ts');
    const checkout = { coto: { mode: 'operator' } };
    __setConfigForTests({ checkout });
    const before = JSON.stringify((await getConfig()).checkout);

    const noAdmin = await postCheckout(new Request('https://admin.changuito.me/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chain: 'coto', operatorWaitMinutes: 45 }),
    }));
    assert.equal(noAdmin.status, 401);

    const noCsrf = await postCheckout(authed('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'not-the-token' },
      body: JSON.stringify({ chain: 'coto', operatorWaitMinutes: 45 }),
    }));
    assert.equal(noCsrf.status, 401);
    assert.equal(JSON.stringify((await getConfig()).checkout), before);
  });

  it('45 writes coto.operator_wait_minutes and 3 and 90 write nothing', async () => {
    const { __setConfigForTests, getConfig } = await import('../config.ts');
    const { resetDb } = await import('../db.ts');
    const checkout = {
      dia: { mode: 'dry_run' },
      coto: { mode: 'operator' },
      caps: { coto: { per_order_centavos: 10, daily_centavos: 20 } },
    };
    __setConfigForTests({ checkout });
    const { queries, sql } = installSql();
    resetDb(sql);

    const low = await postCheckout(authed('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-test' },
      body: JSON.stringify({ chain: 'coto', operatorWaitMinutes: 3 }),
    }));
    assert.equal(low.status, 400);
    const high = await postCheckout(authed('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-test' },
      body: JSON.stringify({ chain: 'coto', operatorWaitMinutes: 90 }),
    }));
    assert.equal(high.status, 400);
    assert.equal(queries.length, 0);
    assert.equal(JSON.stringify((await getConfig()).checkout), JSON.stringify(checkout));

    const ok = await postCheckout(authed('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-test' },
      body: JSON.stringify({ chain: 'coto', operatorWaitMinutes: 45 }),
    }));
    assert.equal(ok.status, 200);
    const stored = (await getConfig()).checkout as {
      dia: unknown;
      caps: unknown;
      coto: { mode: string; operator_wait_minutes?: number };
    };
    assert.equal(stored.coto.mode, 'operator');
    assert.equal(stored.coto.operator_wait_minutes, 45);
    assert.equal(JSON.stringify(stored.dia), JSON.stringify(checkout.dia));
    assert.equal(JSON.stringify(stored.caps), JSON.stringify(checkout.caps));
    assert.match(queries[0] ?? '', /jsonb_set/);
  });

  it('the challenges payload returns modes.coto.operatorWaitMinutes', async () => {
    const { __setConfigForTests } = await import('../config.ts');
    __setConfigForTests({
      checkout: {
        dia: { mode: 'mock' },
        coto: { mode: 'operator', operator_wait_minutes: 45 },
      },
    });
    const res = await getChallenges(authed('/api/admin/challenges'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.modes.coto.mode, 'operator');
    assert.equal(body.modes.coto.operatorWaitMinutes, 45);
  });
});
