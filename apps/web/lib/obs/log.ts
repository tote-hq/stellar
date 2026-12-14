/**
 * Structured log lines for one order (#278). One JSON object per line, with a
 * fixed allowlist of keys. A key outside the list is dropped, not redacted, so
 * free text (a street, an email, an error message) never reaches the log.
 *
 * No imports: tests load this file under --experimental-strip-types.
 */

export const OBS_KEYS = [
  'flow', 'event', 'orderId', 'sessionId', 'jobId', 'replayId', 'seq', 'hop', 'ms',
  'outcome', 'reason', 'phase', 'chain', 'account', 'admin', 'kind', 'line', 'sku',
  'quantity', 'centavos', 'deltaCentavos', 'clicks', 'keys', 'pageKind', 'count', 'source',
] as const;

export type ObsKey = (typeof OBS_KEYS)[number];
export type ObsValue = string | number | boolean | null;
export type ObsFields = Partial<Record<ObsKey, ObsValue>>;

const ALLOWED = new Set<string>(OBS_KEYS);
const ORDER_ID = /^[0-9a-f]{64}$/;
// PostHog session ids are UUIDs (v7 today). Any version nibble is accepted.
const REPLAY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT = 200;

export function isOrderId(value: unknown): value is string {
  return typeof value === 'string' && ORDER_ID.test(value);
}

export function isReplayId(value: unknown): value is string {
  return typeof value === 'string' && REPLAY_ID.test(value);
}

/** Only allowlisted keys with a primitive value. A bad replayId is dropped. */
export function cleanFields(input: Record<string, unknown> | null | undefined): ObsFields {
  const out: ObsFields = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(input)) {
    if (!ALLOWED.has(key)) continue;
    const value = input[key];
    if (key === 'replayId' && !isReplayId(value)) continue;
    if (value === null || typeof value === 'boolean') {
      out[key as ObsKey] = value;
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key as ObsKey] = value;
    } else if (typeof value === 'string') {
      out[key as ObsKey] = value.replace(/[\r\n]+/g, ' ').slice(0, MAX_TEXT);
    }
  }
  return out;
}

let sink: (line: string) => void = (line) => console.log(line);

/** Tests capture the lines. Null restores console.log. */
export function __setObsSinkForTests(next: ((line: string) => void) | null): void {
  sink = next ?? ((line) => console.log(line));
}

/** Write one JSON line. Never throws. */
export function obsLog(flow: string, event: string, fields: Record<string, unknown> = {}): void {
  try {
    const line = JSON.stringify({ ...cleanFields(fields), flow: String(flow), event: String(event) });
    sink(line);
  } catch {
    // Logging never breaks the caller.
  }
}
