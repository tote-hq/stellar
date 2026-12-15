/**
 * The order timeline (#278): `order_event` rows from the web and from the
 * sandbox job. Writes never throw and never decide anything: a failed insert
 * logs and the caller carries on exactly as before (L24/L26).
 *
 * Without DATABASE_URL the rows live in process memory, so a fresh clone and
 * the tests still see a timeline.
 */
import { db, hasDatabase } from '../db.ts';
import { cleanFields, obsLog, type ObsFields } from './log.ts';

export type OrderEventSource = 'web' | 'sandbox';

export interface OrderEvent {
  orderId: string;
  source: OrderEventSource;
  seq: number | null;
  kind: string;
  at: number;
  detail: ObsFields;
}

export interface JobEvent {
  seq?: unknown;
  at?: unknown;
  kind?: unknown;
  [key: string]: unknown;
}

type SqlLike = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<readonly Record<string, unknown>[]>;

let sqlOverride: SqlLike | null = null;

/** Tests pass a fake tagged template. Null goes back to db() or memory. */
export function __setOrderEventSqlForTests(next: SqlLike | null): void {
  sqlOverride = next;
}

function memory(): OrderEvent[] {
  const g = globalThis as typeof globalThis & { __orderEvents?: OrderEvent[] };
  if (!g.__orderEvents) g.__orderEvents = [];
  return g.__orderEvents;
}

/** Tests only. */
export function __resetOrderEventsForTests(): void {
  memory().length = 0;
}

function sql(): SqlLike | null {
  if (sqlOverride) return sqlOverride;
  if (!hasDatabase()) return null;
  return db() as unknown as SqlLike;
}

/*
 * A JSON string goes in as `::text::jsonb`, never as `::jsonb` alone. Postgres
 * reports a bare `::jsonb` parameter as jsonb, and the driver then serializes
 * the string a second time: the column holds a JSON string instead of an
 * object, and `jsonb_to_recordset` refuses it.
 */

/** Rows written before that cast hold the object as a string. */
function detailOf(value: unknown): ObsFields {
  let detail = value;
  if (typeof detail === 'string') {
    try {
      detail = JSON.parse(detail);
    } catch {
      return {};
    }
  }
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return {};
  return cleanFields(detail as Record<string, unknown>);
}

const KIND = /^[a-z_]{1,40}$/;

function kindOf(value: unknown): string | null {
  return typeof value === 'string' && KIND.test(value) ? value : null;
}

/** One web event. Never throws. */
export async function recordOrderEvent(
  orderId: string,
  kind: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const name = kindOf(kind);
  if (!orderId || !name) return;
  const clean = cleanFields(detail);
  try {
    const run = sql();
    if (!run) {
      memory().push({ orderId, source: 'web', seq: null, kind: name, at: Date.now(), detail: clean });
    } else {
      await run`insert into order_event (order_id, source, kind, detail)
        values (${orderId}, 'web', ${name}, ${JSON.stringify(clean)}::text::jsonb)`;
    }
    obsLog('order', name, { ...clean, orderId });
  } catch (err) {
    obsLog('order', 'event_failed', { orderId, kind: name, reason: err instanceof Error ? err.name : 'insert' });
  }
}

function jobRows(events: readonly JobEvent[]): { seq: number; at: number; kind: string; detail: ObsFields }[] {
  const rows = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const seq = event.seq;
    const kind = kindOf(event.kind);
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || !kind) continue;
    const at = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : Date.now();
    const { seq: _s, at: _a, kind: _k, ...rest } = event;
    rows.push({ seq, at, kind, detail: cleanFields(rest) });
  }
  return rows;
}

/**
 * Pull a job's `events` into the table: every seq above the last stored one,
 * in one statement, idempotent on (order_id, source, seq). Never throws.
 */
export async function ingestJobEvents(orderId: string, events: unknown): Promise<void> {
  if (!orderId || !Array.isArray(events) || events.length === 0) return;
  const rows = jobRows(events as JobEvent[]);
  if (rows.length === 0) return;
  try {
    const run = sql();
    if (!run) {
      const stored = memory();
      const last = stored.reduce(
        (max, row) => (row.orderId === orderId && row.source === 'sandbox' && (row.seq ?? 0) > max ? row.seq ?? 0 : max),
        0,
      );
      for (const row of rows) {
        if (row.seq <= last) continue;
        if (stored.some((s) => s.orderId === orderId && s.source === 'sandbox' && s.seq === row.seq)) continue;
        stored.push({ orderId, source: 'sandbox', seq: row.seq, kind: row.kind, at: row.at, detail: row.detail });
      }
      return;
    }
    await run`insert into order_event (order_id, source, seq, kind, at, detail)
      select ${orderId}, 'sandbox', t.seq, t.kind, to_timestamp(t.at / 1000.0), t.detail
      from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as t(seq integer, at bigint, kind text, detail jsonb)
      where t.seq > coalesce(
        (select max(seq) from order_event where order_id = ${orderId} and source = 'sandbox'), 0)
      on conflict (order_id, source, seq) do nothing`;
  } catch (err) {
    obsLog('order', 'event_failed', { orderId, kind: 'ingest', reason: err instanceof Error ? err.name : 'insert' });
  }
}

/** The whole timeline in one query, oldest first (L19). Never throws. */
export async function listOrderEvents(orderId: string): Promise<OrderEvent[]> {
  try {
    const run = sql();
    if (!run) {
      return memory()
        .filter((row) => row.orderId === orderId)
        .sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0));
    }
    const rows = await run`select source, seq, kind, (extract(epoch from at) * 1000)::bigint as at_ms, detail
      from order_event where order_id = ${orderId} order by at, id`;
    return rows.map((row) => ({
      orderId,
      source: row.source === 'sandbox' ? 'sandbox' : 'web',
      seq: typeof row.seq === 'number' ? row.seq : null,
      kind: String(row.kind ?? ''),
      at: Number(row.at_ms ?? 0),
      detail: detailOf(row.detail),
    }));
  } catch (err) {
    obsLog('order', 'event_failed', { orderId, kind: 'list', reason: err instanceof Error ? err.name : 'select' });
    return [];
  }
}

/** PostHog replay link for the order, from its replay_linked event and POSTHOG_PROJECT_ID. */
export function replayUrlFor(events: readonly OrderEvent[], env: NodeJS.ProcessEnv = process.env): string | null {
  const project = (env.POSTHOG_PROJECT_ID ?? '').trim();
  if (!/^[0-9]+$/.test(project)) return null;
  const linked = [...events].reverse().find((row) => row.kind === 'replay_linked' && typeof row.detail.replayId === 'string');
  if (!linked) return null;
  return `https://us.posthog.com/project/${project}/replay/${linked.detail.replayId}`;
}
