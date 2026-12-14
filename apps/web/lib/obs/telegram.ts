/**
 * Telegram alerts from the Worker (#278), for the money states that need a
 * person: resolver_failed, stuck and unknown_outcome. Once per order and kind.
 *
 * `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are read at call time; with
 * either missing, alerts are off. The token is used only to build the request
 * URL: it is never logged, returned or put in an error. The message carries
 * the kind, the first 8 hex of the order id and the admin URL. Nothing else.
 * Nothing here throws, and nothing here changes a poll's response.
 */
import { isOrderId, obsLog } from './log.ts';

export type AlertKind = 'resolver_failed' | 'stuck' | 'unknown_outcome';

const DEDUPE_TTL_S = 86_400;
const SEND_TIMEOUT_MS = 3_000;

interface DedupeStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

const memory = new Map<string, number>();
const memoryStore: DedupeStore = {
  async get(key) {
    const until = memory.get(key);
    return until && until > Date.now() ? 1 : undefined;
  },
  async set(key, _value, ttl) {
    memory.set(key, Date.now() + ttl * 1000);
  },
};

let storeOverride: DedupeStore | null = null;
let fetchOverride: typeof fetch | null = null;

async function dedupeStore(): Promise<DedupeStore> {
  if (storeOverride) return storeOverride;
  if (!process.env.DATABASE_URL) return memoryStore;
  const { kvGet, kvSet } = await import('../kv.ts');
  return { get: kvGet, set: kvSet };
}

export function __setTelegramForTests(opts: { fetch?: typeof fetch | null; store?: DedupeStore | null } | null): void {
  fetchOverride = opts?.fetch ?? null;
  storeOverride = opts?.store ?? null;
  if (!opts) memory.clear();
}

const COPY: Record<AlertKind, string> = {
  resolver_failed: 'No pudimos cerrar el escrow de un pedido.',
  stuck: 'Un pedido lleva más de 15 minutos sin terminar.',
  unknown_outcome: 'Un pago terminó sin saber si se cobró.',
};

export function alertText(kind: AlertKind, orderId: string): string {
  return `⚠️ ${kind}\n${COPY[kind]}\nPedido ${orderId.slice(0, 8)}\nhttps://admin.changuito.me/orders/${orderId}`;
}

/** Send one alert for this order and kind, at most once. Never throws. */
export async function sendAlert(orderId: string, kind: AlertKind): Promise<void> {
  try {
    const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
    const chat = (process.env.TELEGRAM_CHAT_ID ?? '').trim();
    if (!token || !chat || !isOrderId(orderId)) return;
    const store = await dedupeStore();
    const key = `alert:${orderId}:${kind}`;
    if (await store.get(key)) return;
    // Written before the send: a poll every 4s must not send twice.
    await store.set(key, 1, DEDUPE_TTL_S);
    const send = fetchOverride ?? fetch;
    const res = await send(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: alertText(kind, orderId), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      obsLog('alert', 'alert_failed', { orderId, kind, reason: `http_${res.status}` });
      return;
    }
    obsLog('alert', 'alert_sent', { orderId, kind });
  } catch (err) {
    // The error's name only: a fetch error message can carry the URL, and the URL holds the token.
    obsLog('alert', 'alert_failed', { orderId, kind, reason: err instanceof Error ? err.name : 'send' });
  }
}
