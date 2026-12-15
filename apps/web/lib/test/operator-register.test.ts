import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import {
  REGISTER_EVERY_MS,
  __resetRegisterForTests,
  registerForDesk,
} from '../admin/operator-register.ts';
import {
  __resetOperatorPoolForTests,
  __seedOperatorAccountForTests,
  __useSqlPoolForTests,
  registerReported,
  reportedSnapshot,
} from '../checkout/operator-pool.ts';
import type { Sql } from '../db.ts';

/**
 * A console load gives a newly reported account its row, so the operator can
 * log it in before any checkout. Rows that exist and the reported set in
 * memory stay as they are.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
delete env.DATABASE_URL;
delete env.DIRECT_URL;

const TOKEN = 'tok-never-logged';
const originalFetch = globalThis.fetch;
const originalError = console.error;

type Row = { id: string; chain: string; status: string };

/** Enough of Postgres for the pool: the insert, its conflict rule, and the list. */
function fakeSql(rows: Map<string, Row>): Sql {
  return (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('insert into operator_account')) {
      const [id, chain] = values as [string, string];
      if (!rows.has(id)) rows.set(id, { id, chain, status: 'free' });
      else if (!/on conflict \(id\) do nothing/.test(text)) throw new Error('duplicate key');
      return [];
    }
    if (/from operator_account/.test(text) && /select/.test(text)) {
      return [...rows.values()]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((row) => ({
          ...row,
          current_order: null,
          paused_reason: null,
          locked_at: null,
          spent_on: null,
          spent_centavos: 0,
        }));
    }
    return [];
  }) as unknown as Sql;
}

describe('a console load registers newly reported accounts', () => {
  let rows: Map<string, Row>;
  let asked: string[];
  let reports: Record<string, string[] | 'fail'>;
  let logged: string[];

  beforeEach(() => {
    __resetOperatorPoolForTests();
    __resetRegisterForTests();
    rows = new Map();
    asked = [];
    logged = [];
    reports = { 'one.example': ['coto-1'], 'two.example': ['coto-2'] };
    env.SANDBOX_URL = 'https://one.example';
    env.SANDBOX_URLS = 'https://one.example,https://two.example';
    env.SANDBOX_TOKEN = TOKEN;
    __useSqlPoolForTests(fakeSql(rows));
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname !== '/accounts') return Response.json({}, { status: 404 });
      asked.push(url.host);
      const ids = reports[url.host];
      if (ids === undefined || ids === 'fail') throw new TypeError(`down ${TOKEN}`);
      return Response.json({ ids });
    }) as typeof fetch;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    __resetOperatorPoolForTests();
    __resetRegisterForTests();
    delete env.SANDBOX_URL;
    delete env.SANDBOX_URLS;
    delete env.SANDBOX_TOKEN;
  });

  it('AR-01 inserts a reported account the table lacks, free and on its chain', async () => {
    rows.set('coto-1', { id: 'coto-1', chain: 'coto', status: 'free' });
    await registerForDesk(1_000);
    assert.deepEqual(rows.get('coto-2'), { id: 'coto-2', chain: 'coto', status: 'free' });
  });

  it('AR-02 leaves the status of an existing row alone', async () => {
    rows.set('coto-1', { id: 'coto-1', chain: 'coto', status: 'busy' });
    rows.set('coto-2', { id: 'coto-2', chain: 'coto', status: 'paused' });
    await registerForDesk(1_000);
    assert.equal(rows.get('coto-1')?.status, 'busy');
    assert.equal(rows.get('coto-2')?.status, 'paused');
  });

  it('AR-03 does not change which accounts the pool holds as reported', async () => {
    __seedOperatorAccountForTests({
      id: 'coto-1',
      chain: 'coto',
      status: 'free',
      currentOrder: null,
      pausedReason: null,
      lockedAt: null,
      spentOn: null,
      spentCentavos: 0,
    });
    await registerReported([]);
    assert.deepEqual(reportedSnapshot(), ['coto-1']);
    await registerReported(['coto-2']);
    assert.deepEqual(reportedSnapshot(), ['coto-1']);
  });

  it('AR-04 asks the instances once per 30 s', async () => {
    assert.equal(REGISTER_EVERY_MS, 30_000);
    await registerForDesk(1_000);
    await registerForDesk(1_000 + REGISTER_EVERY_MS - 1);
    assert.deepEqual([...asked].sort(), ['one.example', 'two.example']);
    await registerForDesk(1_000 + REGISTER_EVERY_MS);
    assert.equal(asked.length, 4);
  });

  it('AR-05 survives an instance that is down, and a failed insert logs the error name only', async () => {
    reports['one.example'] = 'fail';
    await registerForDesk(1_000);
    assert.deepEqual([...rows.keys()], ['coto-2']);

    __resetRegisterForTests();
    __useSqlPoolForTests((async () => {
      throw new TypeError(`insert ${TOKEN}`);
    }) as unknown as Sql);
    await registerForDesk(2_000);
    assert.deepEqual(logged, ['[admin/register] TypeError']);
  });

  it('AR-07 asks nothing when no instance is configured', async () => {
    delete env.SANDBOX_URL;
    delete env.SANDBOX_URLS;
    await registerForDesk(1_000);
    assert.deepEqual(asked, []);
    assert.equal(rows.size, 0);
  });

  describe('the route', () => {
    let GET: (req: Request) => Promise<Response>;
    let cookie: string;

    before(async () => {
      const { signAdminCookie, ADMIN_COOKIE } = await import('../admin/cookie.ts');
      const { __setAdminStoreForTests } = await import('../admin/store.ts');
      const token = await signAdminCookie(
        { exp: Date.now() + 60_000, csrf: 'csrf-test', jti: 'jti-register' },
        'test-only-admin-secret',
      );
      assert.ok(token);
      cookie = `${ADMIN_COOKIE}=${token}`;
      __setAdminStoreForTests({
        async sessionByHash() {
          return { adminId: 'op' };
        },
        async notifyOnce() {
          return undefined;
        },
      } as never);
      GET = (await import('../../app/api/admin/challenges/route.ts')).GET;
    });

    after(async () => {
      const { __setAdminStoreForTests } = await import('../admin/store.ts');
      __setAdminStoreForTests(null);
    });

    const load = (headers: Record<string, string>) =>
      GET(new Request('https://admin.changuito.me/api/admin/challenges', { headers }));

    it('AR-06 lists a newly reported account on the first load', async () => {
      const res = await load({ cookie });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { accounts: { id: string; status: string }[] };
      assert.deepEqual(body.accounts.map((row) => [row.id, row.status]), [['coto-1', 'free'], ['coto-2', 'free']]);
    });

    it('asks no instance without an admin session', async () => {
      const res = await load({});
      assert.equal(res.status, 401);
      assert.deepEqual(asked, []);
    });
  });
});
