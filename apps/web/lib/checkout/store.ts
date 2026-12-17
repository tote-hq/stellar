import { hasDatabase } from '../db.ts';
import { kvGet, kvSet } from '../kv.ts';
import { db } from '../db.ts';
import type { ComparisonQuote } from './compare-fee.ts';
import type { ManualState } from './manual-policy.ts';

/**
 * A checkout between the quote and the settle: what the shopper was quoted,
 * which sandbox job is buying it, and how it ended.
 *
 * Same shape as lib/agent/turn-store.ts: the `kv` table when DATABASE_URL is
 * set, an in-process Map when not, so a fresh clone runs. The Map lives on
 * `globalThis` because Next compiles each route into its own bundle, and
 * /quote, /start and /[orderId] must see the same one.
 *
 * Losing a record is survivable: the escrow holds the money, not this store,
 * and the buyer can refund on chain after the deadline without us.
 */
export interface CheckoutRecord {
  checkoutKind?: 'manual_fee_v1' | 'coto_real_v1';
  orderNonce?: string;
  manual?: ManualState;
  /** Chosen at start and kept for this order. A later config flip does not move it. */
  manualFlow?: 'viewer' | 'guided' | 'headless';
  /** Hex of the 32-byte order id. */
  orderId: string;
  buyer: string;
  /** USDC base units the order must lock, as a decimal string. */
  amount: string;
  /** US cents, for display. */
  amountCents: number;
  /** Hex. */
  basketHash: string;
  arsPerUsd: number;
  rateSource?: string;
  /** Envío quoted at `postalCode`, in centavos; part of `amount`. */
  shippingCentavos?: number;
  /** Where the shopper browsed: the sandbox delivers here when their Día account has no saved address. */
  postalCode?: string;
  /**
   * Server-side Coto delivery address for checkoutKind coto_real_v1.
   * Never copied onto a shopper response.
   */
  resolvedAddress?: { postalCode: string; street: string; number?: string; city: string; complement?: string };
  fulfillment?: 'home' | 'pickup';
  /** City asked in chat. The delivery city, if edited, is on resolvedAddress. */
  city?: string;
  shippingProvisionCentavos?: number;
  /** ARS centavos locked for goods, the fee and the shipping provision. */
  lockCentavos?: number;
  /** Pesos as the shopper saw them. */
  totalDisplay: string;
  retailer: string;
  lines: { name: string; skuId: string; quantity: number; lineTotal: string }[];
  /** The shopper's own cart link at the store. */
  handoffUrl: string | null;
  createdAt: number;
  /** What the quote decided (lib/checkout/mode.ts). Absent on records from before it existed. */
  mode?: 'live' | 'demo' | 'mock';
  /**
   * Chain mode resolved at quote and trusted at start. Absent on records
   * quoted before it existed: those keep today's start path.
   * `fulfillment` above is Coto home vs pickup, so this is a separate field.
   */
  fulfillmentMode?: {
    mode: 'off' | 'mock' | 'dry_run' | 'self' | 'operator';
    reason?: 'manual_unavailable' | 'no_operator_account' | 'not_configured' | 'not_implemented' | 'bad_config';
  };
  /**
   * Set while an operator order waits for an account. Cleared when the job
   * starts. The shopper status carries the position, never this timestamp.
   */
  operatorQueuedAt?: number;
  /** Escrow deadline in ms, kept so a later poll uses the same margin. */
  operatorDeadlineMs?: number;
  /** Seconds the quote asked the escrow to lock. Absent means the one-hour default. */
  timeoutSecs?: number;
  /** Server-side lock. Never copied onto a shopper response. */
  operatorAccountId?: string;
  /** Daily room left on the account that was claimed, for the worker's pay check. */
  operatorCapRemaining?: number;
  /**
   * Present when the shopper compared this Día basket. `amount` / `amountCents`
   * include the fee (may be 0). Absent on every other checkout, including the 0.10 preparation fee.
   */
  comparison?: ComparisonQuote;
  checkoutPath?: 'solo_dia' | 'solo_coto' | 'dual';

  jobId?: string;
  /**
   * Base64 of the `open` message the server built for this order, with the
   * resolver as fee payer. The resolver co-signs exactly these bytes and
   * nothing else: its key pays the fee, so it must not sign whatever the
   * browser sends back.
   */
  openMessage?: string;
  /** Server-derived transaction identity, persisted before broadcasting. Not proof of funding. */
  openAttemptSig?: string;
  openSig?: string;
  /** Last phase the sandbox reported. */
  phase?: string;
  outcome?: 'settled' | 'refunded';
  closeSig?: string;
  /** The store's cart id the sandbox bought with: evidence, never shown as a link. */
  storeOrderForm?: string;
  /** What the store answered to the card: placed, declined, not_attempted, error. */
  payment?: string;
  /** Día's order number, when the order was placed. */
  storeOrderId?: string;
  error?: string;
  /** When the sandbox job was started (ms). The stuck alert counts from here. */
  startedAt?: number;
  /** Failed settle/refund attempts by the resolver, for the alert (lib/checkout/resolver-alert.ts). */
  closeFailures?: number;
  /** Which alert has already been logged server-side, so a poll every 3 s logs it once. */
  alertLogged?: 'resolver_failed' | 'stuck';
  /** Store total the worker reported after a placed pay, in centavos. */
  chargedTotalCentavos?: number;
  /** Worker failure code kept so a later poll can show shopperCopy. Not a secret. */
  resultCode?: string;
  /** Error message stored next to resultCode. Never copied onto the shopper JSON. */
  resultMessage?: string;
  /** The unknown-outcome operator alert has already been logged for this order. */
  unknownAlerted?: boolean;
  /** An operator closed this order from the admin after an unknown payment. Never copied onto the shopper JSON. */
  operatorResolved?: boolean;
  /** #278: the timeline already has this order's job_end / closed row. */
  obsJobEnd?: boolean;
  obsClosed?: boolean;
}

const TTL_SECONDS = 60 * 60 * 24;
/** Held until a person checks the store, so it outlives a weekend. */
const UNKNOWN_TTL_SECONDS = TTL_SECONDS * 30;

export function recordTtlSeconds(rec: Pick<CheckoutRecord, 'checkoutKind' | 'payment' | 'outcome'>): number {
  return rec.checkoutKind === 'coto_real_v1' && rec.payment === 'unknown' && !rec.outcome ? UNKNOWN_TTL_SECONDS : TTL_SECONDS;
}
const KEY = (orderId: string) => `checkout:${orderId}`;
const BUYER_KEY = (buyer: string) => `checkout-buyer:${buyer}`;

/** A stored outcome, and the fields that describe it, stay when the write has none. */
function preserveTerminal(stored: CheckoutRecord | undefined, incoming: CheckoutRecord): CheckoutRecord {
  if (!stored?.outcome || incoming.outcome) return incoming;
  return {
    ...incoming,
    outcome: stored.outcome,
    closeSig: stored.closeSig,
    error: stored.error,
    payment: stored.payment,
    storeOrderId: stored.storeOrderId,
    resultCode: stored.resultCode,
    operatorResolved: stored.operatorResolved,
  };
}

interface Store {
  get(orderId: string): Promise<CheckoutRecord | undefined>;
  set(rec: CheckoutRecord): Promise<void>;
  listByBuyer(buyer: string): Promise<CheckoutRecord[]>;
  /** Buyer per order, in at most two queries. A missing order maps to null. */
  buyersOf(orderIds: readonly string[]): Promise<Map<string, string | null>>;
}

function buyerOf(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function postgresStore(): Store {
  return {
    async get(orderId) {
      const legacy = (await kvGet(KEY(orderId))) as CheckoutRecord | undefined;
      if (legacy) return legacy;
      // Manual orders have no cache expiry. During a rolling migration a missing
      // table must not break legacy lookups, but manual writes still fail closed.
      try {
        const rows = await db()`select record from manual_checkout where order_id=${orderId}`;
        return rows[0]?.record as CheckoutRecord | undefined;
      } catch (err) {
        if ((err as { code?: string }).code === '42P01') return undefined;
        throw err;
      }
    },
    async buyersOf(orderIds) {
      const ids = [...new Set(orderIds)];
      const found = new Map<string, string | null>(ids.map((id) => [id, null]));
      if (ids.length === 0) return found;
      const sql = db();
      // kv wins over manual_checkout, as in get().
      const fromKv = new Map<string, string | null>();
      const kvRows = await sql`
        select key, value->>'buyer' as buyer from kv
         where key in ${sql(ids.map(KEY))} and expires_at > now()`;
      for (const row of kvRows as unknown as { key: string; buyer: unknown }[]) {
        fromKv.set(row.key.slice(KEY('').length), buyerOf(row.buyer));
      }
      const rest = ids.filter((id) => !fromKv.has(id));
      if (rest.length > 0) {
        try {
          const rows = await sql`
            select order_id, record->>'buyer' as buyer from manual_checkout
             where order_id in ${sql(rest)}`;
          for (const row of rows as unknown as { order_id: string; buyer: unknown }[]) {
            found.set(row.order_id, buyerOf(row.buyer));
          }
        } catch (err) {
          if ((err as { code?: string }).code !== '42P01') throw err;
        }
      }
      for (const [id, buyer] of fromKv) found.set(id, buyer);
      return found;
    },
    async listByBuyer(buyer) {
      let manual: CheckoutRecord[] = [];
      try {
        const rows = await db()`select record from manual_checkout where record->>'buyer'=${buyer} order by updated_at desc limit 50`;
        manual = rows.map((row) => row.record as CheckoutRecord);
      } catch (err) {
        if ((err as { code?: string }).code !== '42P01') throw err;
      }
      const ids = ((await kvGet(BUYER_KEY(buyer))) as string[] | undefined) ?? [];
      const rest = (await Promise.all(ids.map(async (id) => (await kvGet(KEY(id))) as CheckoutRecord | undefined)))
        .filter((rec): rec is CheckoutRecord => Boolean(rec));
      const seen = new Set(manual.map((rec) => rec.orderId));
      return [...manual, ...rest.filter((rec) => !seen.has(rec.orderId))];
    },
    async set(rec) {
      if (rec.checkoutKind === 'manual_fee_v1') {
        await db()`insert into manual_checkout(order_id,record) values(${rec.orderId},${db().json(rec as never)})
          on conflict(order_id) do update set record = case
            when manual_checkout.event_seq > ${rec.manual?.sequence ?? 0}
            then manual_checkout.record || ${db().json(rec as never)} || jsonb_build_object(
              'manual', manual_checkout.record->'manual', 'jobId', manual_checkout.record->'jobId',
              'phase', manual_checkout.record->'phase', 'storeOrderId', manual_checkout.record->'storeOrderId')
            else manual_checkout.record || ${db().json(rec as never)} end, updated_at=now()`;
        return;
      }
      // outcome is terminal. A status poll that still holds the pre-close
      // copy must not wipe a refund or a settle that already landed. One
      // statement, so two lambdas cannot interleave a read and a write.
      const sql = db();
      await sql`
        insert into kv (key, value, expires_at)
        values (${KEY(rec.orderId)}, ${sql.json(rec as never)}, now() + make_interval(secs => ${recordTtlSeconds(rec)}))
        on conflict (key) do update
           set value = case
             when jsonb_typeof(kv.value->'outcome') = 'string'
              and jsonb_typeof(excluded.value->'outcome') is distinct from 'string'
             then excluded.value || jsonb_build_object(
               'outcome', kv.value->'outcome',
               'closeSig', kv.value->'closeSig',
               'error', kv.value->'error',
               'payment', kv.value->'payment',
               'storeOrderId', kv.value->'storeOrderId',
               'resultCode', kv.value->'resultCode',
               'operatorResolved', kv.value->'operatorResolved')
             else excluded.value
           end,
               expires_at = excluded.expires_at`;
      const ids = ((await kvGet(BUYER_KEY(rec.buyer))) as string[] | undefined) ?? [];
      if (!ids.includes(rec.orderId)) {
        await kvSet(BUYER_KEY(rec.buyer), [rec.orderId, ...ids].slice(0, 50), TTL_SECONDS);
      }
    },
  };
}

const g = globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> };

function memoryStore(): Store {
  const map = (g.__chgCheckouts ??= new Map());
  return {
    async get(orderId) {
      return map.get(orderId);
    },
    async buyersOf(orderIds) {
      return new Map([...new Set(orderIds)].map((id) => [id, buyerOf(map.get(id)?.buyer)]));
    },
    async listByBuyer(buyer) {
      return [...map.values()].filter((rec) => rec.buyer === buyer);
    },
    async set(rec) {
      map.set(rec.orderId, preserveTerminal(map.get(rec.orderId), rec));
    },
  };
}

let store: Store | undefined;

export function checkoutStore(): Store {
  if (!store) store = hasDatabase() ? postgresStore() : memoryStore();
  return store;
}
