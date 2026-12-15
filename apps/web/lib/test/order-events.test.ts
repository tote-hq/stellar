import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import type { AdminStore } from '../admin/store.ts';

const env = process.env as Record<string, string | undefined>;
env.ADMIN_SESSION_SECRET = 'test-only-admin-secret';
delete env.DATABASE_URL;

const ORDER = 'ab'.repeat(32);

type Call = { text: string; values: unknown[] };

function fakeSql(rows: Record<string, unknown>[] = [], fail = false) {
  const calls: Call[] = [];
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join('?'), values });
    if (fail) throw Object.assign(new Error('connection reset ' + 'Aguirre 325'), { name: 'PostgresError' });
    return rows;
  };
  return { calls, run };
}

describe('order events (#278)', () => {
  afterEach(async () => {
    const { __setOrderEventSqlForTests, __resetOrderEventsForTests } = await import('../obs/order-events.ts');
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setOrderEventSqlForTests(null);
    __resetOrderEventsForTests();
    __setObsSinkForTests(null);
    delete env.POSTHOG_PROJECT_ID;
  });

  it('record writes one row with allowlisted detail', async () => {
    const { recordOrderEvent, __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests(() => {});
    const fake = fakeSql();
    __setOrderEventSqlForTests(fake.run);
    await recordOrderEvent(ORDER, 'quote', { chain: 'coto', centavos: 247400, street: 'Aguirre 325', email: 'a@b.co' });
    assert.equal(fake.calls.length, 1);
    assert.match(fake.calls[0]!.text, /insert into order_event/);
    const detail = JSON.parse(String(fake.calls[0]!.values.at(-1)));
    assert.deepEqual(detail, { chain: 'coto', centavos: 247400 });
    assert.equal(JSON.stringify(fake.calls).includes('Aguirre'), false);
  });

  it('ingestJobEvents inserts only seq above the last stored, in one statement', async () => {
    const { ingestJobEvents, __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    const fake = fakeSql();
    __setOrderEventSqlForTests(fake.run);
    await ingestJobEvents(ORDER, [
      { seq: 1, at: 1000, kind: 'phase', phase: 'shop' },
      { seq: 2, at: 2000, kind: 'line_result', line: 'Leche', outcome: 'added', street: 'x' },
      { seq: 'bad', kind: 'phase' },
    ]);
    assert.equal(fake.calls.length, 1);
    const text = fake.calls[0]!.text;
    assert.match(text, /where t\.seq > coalesce\(/);
    assert.match(text, /on conflict \(order_id, source, seq\) do nothing/);
    const rows = JSON.parse(String(fake.calls[0]!.values[1]));
    assert.equal(rows.length, 2);
    assert.equal('street' in rows[1].detail, false);
  });

  it('ingestJobEvents twice inserts nothing new', async () => {
    const { ingestJobEvents, listOrderEvents } = await import('../obs/order-events.ts');
    const events = [{ seq: 1, at: 1000, kind: 'phase', phase: 'shop' }, { seq: 2, at: 2000, kind: 'phase', phase: 'caja' }];
    await ingestJobEvents(ORDER, events);
    await ingestJobEvents(ORDER, events);
    await ingestJobEvents(ORDER, [...events, { seq: 3, at: 3000, kind: 'phase', phase: 'payment' }]);
    const listed = await listOrderEvents(ORDER);
    assert.deepEqual(listed.map((row) => row.seq), [1, 2, 3]);
  });

  it('listOrderEvents reads in one query ordered by at', async () => {
    const { listOrderEvents, __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    const fake = fakeSql([
      { source: 'web', seq: null, kind: 'quote', at_ms: 1000, detail: { chain: 'coto' } },
      { source: 'sandbox', seq: 1, kind: 'phase', at_ms: 2000, detail: { phase: 'shop' } },
    ]);
    __setOrderEventSqlForTests(fake.run);
    const listed = await listOrderEvents(ORDER);
    assert.equal(fake.calls.length, 1);
    assert.match(fake.calls[0]!.text, /order by at/);
    assert.deepEqual(listed.map((row) => row.kind), ['quote', 'phase']);
    assert.equal(listed[1]!.source, 'sandbox');
  });

  it('OE-01 both writes cast the JSON string through text, so the driver does not serialize it twice', async () => {
    const { ingestJobEvents, recordOrderEvent, __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests(() => {});
    const fake = fakeSql();
    __setOrderEventSqlForTests(fake.run);
    await recordOrderEvent(ORDER, 'quote', { chain: 'coto' });
    await ingestJobEvents(ORDER, [{ seq: 1, at: 1000, kind: 'phase', phase: 'shop' }]);
    assert.equal(fake.calls.length, 2);
    for (const call of fake.calls) {
      assert.match(call.text, /\?::text::jsonb/);
      assert.doesNotMatch(call.text, /\?::jsonb/);
    }
  });

  it('OE-02 a detail stored as a JSON string still reads as its fields', async () => {
    const { listOrderEvents, __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    const fake = fakeSql([
      { source: 'web', seq: null, kind: 'quote', at_ms: 1, detail: '{"chain":"coto","street":"x"}' },
      { source: 'web', seq: null, kind: 'quote', at_ms: 2, detail: 'not json' },
      { source: 'web', seq: null, kind: 'quote', at_ms: 3, detail: null },
    ]);
    __setOrderEventSqlForTests(fake.run);
    const listed = await listOrderEvents(ORDER);
    assert.deepEqual(listed.map((row) => row.detail), [{ chain: 'coto' }, {}, {}]);
  });

  it('events route refuses a request without an admin session', async () => {
    const { GET } = await import('../../app/api/admin/orders/[id]/events/route.ts');
    const res = await GET(new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/events`), {
      params: Promise.resolve({ id: ORDER }),
    });
    assert.equal(res.status, 401);
  });

  it('events route returns replayUrl only when POSTHOG_PROJECT_ID is set', async () => {
    const { GET } = await import('../../app/api/admin/orders/[id]/events/route.ts');
    const { recordOrderEvent } = await import('../obs/order-events.ts');
    const { __setAdminStoreForTests } = await import('../admin/store.ts');
    const { signAdminCookie } = await import('../admin/cookie.ts');
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    __setObsSinkForTests(() => {});
    __setAdminStoreForTests({ async sessionByHash() { return { id: 'session' } as never; } } as unknown as AdminStore);
    try {
      const token = await signAdminCookie({ exp: Date.now() + 60_000, csrf: 'c', jti: 'j' }, 'test-only-admin-secret');
      const call = () => GET(new Request(`https://admin.changuito.me/api/admin/orders/${ORDER}/events`, {
        headers: { cookie: `chg_admin=${token}` },
      }), { params: Promise.resolve({ id: ORDER }) });
      await recordOrderEvent(ORDER, 'replay_linked', { replayId: '0193b2a0-7c1e-7a3b-9f00-1234567890ab' });
      const without = await (await call()).json();
      assert.equal(without.replayUrl, null);
      assert.equal(without.events.length, 1);
      env.POSTHOG_PROJECT_ID = '12345';
      const withId = await (await call()).json();
      assert.equal(withId.replayUrl, 'https://us.posthog.com/project/12345/replay/0193b2a0-7c1e-7a3b-9f00-1234567890ab');
    } finally {
      __setAdminStoreForTests(null);
    }
  });

  it('a failed insert logs and does not throw', async () => {
    const { recordOrderEvent, ingestJobEvents, listOrderEvents, __setOrderEventSqlForTests } = await import('../obs/order-events.ts');
    const { __setObsSinkForTests } = await import('../obs/log.ts');
    const lines: string[] = [];
    __setObsSinkForTests((line) => lines.push(line));
    __setOrderEventSqlForTests(fakeSql([], true).run);
    await recordOrderEvent(ORDER, 'quote', { chain: 'coto' });
    await ingestJobEvents(ORDER, [{ seq: 1, kind: 'phase' }]);
    assert.deepEqual(await listOrderEvents(ORDER), []);
    assert.equal(lines.length, 3);
    for (const line of lines) {
      const row = JSON.parse(line);
      assert.equal(row.event, 'event_failed');
      assert.equal(row.reason, 'PostgresError');
    }
    assert.equal(lines.join('\n').includes('Aguirre'), false);
  });
});
