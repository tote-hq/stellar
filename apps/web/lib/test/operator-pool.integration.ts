/**
 * OP-01 and OP-02 need a real Postgres so two claims can run at once.
 * Not part of `npm test`: the unit glob is lib/test/*.test.ts.
 *
 * Run from apps/web:
 *   node --experimental-strip-types --test lib/test/operator-pool.integration.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import postgres from 'postgres';

import {
  __resetOperatorPoolForTests,
  __useSqlPoolForTests,
  acquire,
  sweepStale,
} from '../checkout/operator-pool.ts';

delete process.env.DATABASE_URL;

const PORT = 55432;
const NAME = `chg-op-pool-${process.pid}`;
const DB = `postgres://postgres:op@127.0.0.1:${PORT}/op`;

function docker(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('operator pool against Postgres', () => {
  let sql: ReturnType<typeof postgres>;

  before(async () => {
    docker(['rm', '-f', NAME]);
    const started = docker([
      'run', '-d', '--rm', '--name', NAME,
      '-e', 'POSTGRES_PASSWORD=op',
      '-e', 'POSTGRES_DB=op',
      '-p', `${PORT}:5432`,
      'postgres:16-alpine',
    ]);
    if (started.status !== 0) throw new Error(started.stderr || 'docker run failed');
    // pg_isready also succeeds on the entrypoint's temporary server, which then
    // shuts down. Wait until init has finished so the client hits the real one.
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const probe = docker(['exec', NAME, 'pg_isready', '-U', 'postgres', '-d', 'op']);
      const logs = docker(['logs', NAME]);
      const text = `${logs.stdout}\n${logs.stderr}`;
      if (probe.status === 0 && text.includes('init process complete')) {
        ready = true;
        break;
      }
      await delay(500);
    }
    if (!ready) throw new Error('postgres did not become ready');
    const admin = postgres(DB, { max: 1, prepare: false, fetch_types: false });
    await admin.unsafe('drop schema if exists op188 cascade');
    await admin.unsafe('create schema op188');
    await admin.end();
    sql = postgres(DB, { max: 4, prepare: false, fetch_types: false, connection: { search_path: 'op188' } });
    const migration = readFileSync(new URL('../../../../supabase/migrations/0015_operator_account.sql', import.meta.url), 'utf8');
    for (const statement of migration.split(';').map((part) => part.trim()).filter(Boolean)) {
      await sql.unsafe(statement);
    }
    __useSqlPoolForTests(sql);
  });

  after(async () => {
    __resetOperatorPoolForTests();
    if (sql) await sql.end({ timeout: 5 });
    docker(['rm', '-f', NAME]);
  });

  async function reset(rows: string[]): Promise<void> {
    __resetOperatorPoolForTests();
    __useSqlPoolForTests(sql);
    await sql.unsafe('delete from operator_account');
    for (const id of rows) {
      await sql`insert into operator_account (id, chain, status) values (${id}, 'coto', 'free')`;
    }
  }

  it('OP-01 gives two simultaneous claims two different accounts', async () => {
    await reset(['coto-a', 'coto-b']);
    const reportedIds = ['coto-a', 'coto-b'];
    const deadlineMs = Date.now() + 3_600_000;
    const [left, right] = await Promise.all([
      acquire('coto', 'order-left', { reportedIds, deadlineMs, dailyCentavos: 1_000_000_000 }),
      acquire('coto', 'order-right', { reportedIds, deadlineMs, dailyCentavos: 1_000_000_000 }),
    ]);
    assert.equal(left.kind, 'acquired');
    assert.equal(right.kind, 'acquired');
    if (left.kind !== 'acquired' || right.kind !== 'acquired') return;
    assert.notEqual(left.accountId, right.accountId);
    const busy = await sql`select id, current_order from operator_account where status = 'busy' order by id`;
    assert.equal(busy.length, 2);
  });

  it('OP-02 queues the second claim when only one account is free', async () => {
    await reset(['coto-a']);
    const reportedIds = ['coto-a'];
    const deadlineMs = Date.now() + 3_600_000;
    const [left, right] = await Promise.all([
      acquire('coto', 'order-one', { reportedIds, deadlineMs, dailyCentavos: 1_000_000_000 }),
      acquire('coto', 'order-two', { reportedIds, deadlineMs, dailyCentavos: 1_000_000_000 }),
    ]);
    const kinds = [left.kind, right.kind].sort();
    assert.deepEqual(kinds, ['acquired', 'queued']);
    const queued = left.kind === 'queued' ? left : right;
    assert.equal(queued.kind, 'queued');
    if (queued.kind === 'queued') assert.equal(queued.position, 1);
    const busy = await sql`select count(*)::int as n from operator_account where status = 'busy'`;
    assert.equal(Number(busy[0]?.n), 1);
  });

  it('sweepStale frees a Postgres row locked 156 minutes ago and keeps one locked 149 minutes ago', async () => {
    await reset(['coto-a', 'coto-b', 'coto-c', 'coto-d']);
    const now = Date.now();
    const staleOrder = 'aa'.repeat(32);
    const freshOrder = 'bb'.repeat(32);
    await sql`
      update operator_account
         set status = 'busy',
             current_order = ${staleOrder},
             locked_at = ${new Date(now - 156 * 60 * 1000)}
       where id = 'coto-a'`;
    await sql`
      update operator_account
         set status = 'busy',
             current_order = ${freshOrder},
             locked_at = ${new Date(now - 149 * 60 * 1000)}
       where id = 'coto-b'`;
    await sql`
      update operator_account
         set status = 'paused',
             paused_reason = 'captcha',
             locked_at = ${new Date(now - 200 * 60 * 1000)}
       where id = 'coto-c'`;

    const freed = await sweepStale(now);
    assert.deepEqual(freed, ['coto-a']);
    const rows = await sql`
      select id, status, current_order
        from operator_account
       order by id`;
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    assert.equal(byId.get('coto-a')?.status, 'free');
    assert.equal(byId.get('coto-a')?.current_order, null);
    assert.equal(byId.get('coto-b')?.status, 'busy');
    assert.equal(byId.get('coto-b')?.current_order, freshOrder);
    assert.equal(byId.get('coto-c')?.status, 'paused');
    assert.equal(byId.get('coto-d')?.status, 'free');
  });
});
