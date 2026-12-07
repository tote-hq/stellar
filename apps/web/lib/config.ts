/**
 * Runtime switches from the `config` table (migration 0008), so the operator
 * can flip them without a redeploy: `npm run config -- set checkout '{"coto":{"mode":"operator"}}'`.
 * `turnstile_disabled` is the same shape (`npm run config -- set turnstile_disabled true`).
 *
 * How a basket is fulfilled lives on the `checkout` row. The old keys
 * `sandbox_mock`, `sandbox_mock_fail`, `manual_checkout_enabled`,
 * `manual_checkout_flow` and `chat_dual_checkout_demo` are read only while
 * the row, or that field, is missing. `COTO_REAL_ENABLED` is not read.
 *
 * The table is the only source. A missing row, a missing table or no
 * DATABASE_URL all read as "off", the conservative direction for every flag
 * here: Turnstile stays on unless `turnstile_disabled` is explicitly true.
 * `manual_checkout_flow` is the exception: anything other than
 * `guided` or `headless` reads as `viewer`, which is today's remote browser.
 * Reads are cached for 15 seconds per instance, so a flip takes effect
 * within that on every lambda.
 */
import { COTO_FLOOR_WHEN_ABSENT, DIA_FLOOR_WHEN_ABSENT } from './checkout/minimums.ts';
import { db, hasDatabase } from './db.ts';

const TTL_MS = 15_000;

let cached: { at: number; values: Record<string, unknown> } | null = null;

export async function getConfig(now = Date.now()): Promise<Record<string, unknown>> {
  if (cached && now - cached.at < TTL_MS) return cached.values;
  let values: Record<string, unknown> = {};
  if (hasDatabase()) {
    try {
      const rows = await db()`select key, value from config`;
      values = Object.fromEntries(rows.map((r) => [r.key as string, r.value]));
    } catch (err) {
      // A missing table (migration not applied) or a down database: every flag off.
      console.warn('[config] read failed; flags read as off:', err instanceof Error ? err.message : err);
    }
  }
  cached = { at: now, values };
  return values;
}

/** Only a JSON `true` (or the string "true") turns a flag on. */
export function flagOn(values: Record<string, unknown>, key: string): boolean {
  const v = values[key];
  return v === true || v === 'true';
}

/** Presentation of manual checkout. Unknown, missing and a down database are `viewer`. */
export type ManualCheckoutFlow = 'viewer' | 'guided' | 'headless';

export type DiaCheckoutMode = 'off' | 'mock' | 'dry_run' | 'self' | 'operator';
export type CotoCheckoutMode = 'off' | 'mock' | 'operator';
export type CheckoutParseReason = 'bad_config' | 'not_configured';

export interface CheckoutCaps {
  per_order_centavos: number;
  daily_centavos: number;
}

export interface CheckoutConfig {
  dia: {
    mode: DiaCheckoutMode;
    flow: ManualCheckoutFlow;
    reason?: CheckoutParseReason;
    homeMinimumCentavos: number;
  };
  coto: {
    mode: CotoCheckoutMode;
    reason?: CheckoutParseReason;
    homeMinimumCentavos: number;
    /** Minutes a Coto screen challenge waits. Always 5..60; missing reads as 30. */
    operatorWaitMinutes: number;
  };
  mockFail: boolean;
  dualDemo: boolean;
  caps: { dia: CheckoutCaps; coto: CheckoutCaps };
}

/** Inclusive bounds for `checkout.coto.operator_wait_minutes`. */
export const OPERATOR_WAIT_MIN_MINUTES = 5;
export const OPERATOR_WAIT_MAX_MINUTES = 60;
export const OPERATOR_WAIT_DEFAULT_MINUTES = 30;

/**
 * What a stored wait means. An integer outside 5..60 is clamped. Anything
 * else, including a missing field, reads as 30.
 */
export function operatorWaitMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return OPERATOR_WAIT_DEFAULT_MINUTES;
  if (value < OPERATOR_WAIT_MIN_MINUTES) return OPERATOR_WAIT_MIN_MINUTES;
  if (value > OPERATOR_WAIT_MAX_MINUTES) return OPERATOR_WAIT_MAX_MINUTES;
  return value;
}

/** A value the console and the CLI may store. Out of range is a rejected write. */
export function isOperatorWaitMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= OPERATOR_WAIT_MIN_MINUTES &&
    value <= OPERATOR_WAIT_MAX_MINUTES
  );
}

const DIA_MODES: readonly DiaCheckoutMode[] = ['off', 'mock', 'dry_run', 'self', 'operator'];
const COTO_MODES: readonly CotoCheckoutMode[] = ['off', 'mock', 'operator'];
const FLOWS: readonly ManualCheckoutFlow[] = ['viewer', 'guided', 'headless'];
const ZERO_CAPS: CheckoutCaps = { per_order_centavos: 0, daily_centavos: 0 };

const CHECKOUT_PATHS = [
  'coto.mode',
  'dia.mode',
  'dia.flow',
  'dia.home_minimum_centavos',
  'coto.home_minimum_centavos',
  'coto.operator_wait_minutes',
  'mock_fail',
  'dual_demo',
  'caps.coto.per_order_centavos',
  'caps.coto.daily_centavos',
  'caps.dia.per_order_centavos',
  'caps.dia.daily_centavos',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function derivedFlow(values: Record<string, unknown>): ManualCheckoutFlow {
  const value = values.manual_checkout_flow;
  return value === 'guided' || value === 'headless' ? value : 'viewer';
}

function derivedDiaMode(values: Record<string, unknown>): DiaCheckoutMode {
  if (flagOn(values, 'sandbox_mock')) return 'mock';
  if (flagOn(values, 'manual_checkout_enabled')) return 'self';
  return 'dry_run';
}

function derivedCoto(values: Record<string, unknown>): { mode: CotoCheckoutMode; reason?: CheckoutParseReason } {
  if (flagOn(values, 'sandbox_mock')) return { mode: 'mock' };
  return { mode: 'off', reason: 'not_configured' };
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** A present floor. 0 means home delivery has no goods floor, so a bad value must not become 0. */
function isHomeFloor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Absent key: that chain's default. A stored value that is not a non-negative
 * safe integer uses the same default and does not affect `mode`.
 */
function readHomeFloor(chain: unknown, absent: number): number {
  if (!isRecord(chain) || !('home_minimum_centavos' in chain)) return absent;
  return isHomeFloor(chain.home_minimum_centavos) ? chain.home_minimum_centavos : absent;
}

function readOperatorWait(chain: unknown): number {
  if (!isRecord(chain) || !('operator_wait_minutes' in chain)) return OPERATOR_WAIT_DEFAULT_MINUTES;
  return operatorWaitMinutes(chain.operator_wait_minutes);
}

function readCaps(raw: unknown): CheckoutCaps {
  if (!isRecord(raw)) return { ...ZERO_CAPS };
  return {
    per_order_centavos: nonNegative(raw.per_order_centavos),
    daily_centavos: nonNegative(raw.daily_centavos),
  };
}

function readDia(
  row: Record<string, unknown> | null,
  values: Record<string, unknown>,
): { mode: DiaCheckoutMode; reason?: CheckoutParseReason } {
  if (!row || !('dia' in row)) return { mode: derivedDiaMode(values) };
  const dia = row.dia;
  if (!isRecord(dia) || !DIA_MODES.includes(dia.mode as DiaCheckoutMode)) {
    return { mode: 'off', reason: 'bad_config' };
  }
  return { mode: dia.mode as DiaCheckoutMode };
}

function readCoto(
  row: Record<string, unknown> | null,
  values: Record<string, unknown>,
): { mode: CotoCheckoutMode; reason?: CheckoutParseReason } {
  if (!row || !('coto' in row)) return derivedCoto(values);
  const coto = row.coto;
  if (!isRecord(coto) || !COTO_MODES.includes(coto.mode as CotoCheckoutMode)) {
    return { mode: 'off', reason: 'bad_config' };
  }
  return { mode: coto.mode as CotoCheckoutMode };
}

function readFlow(row: Record<string, unknown> | null, values: Record<string, unknown>): ManualCheckoutFlow {
  if (!row || !isRecord(row.dia) || !('flow' in row.dia)) return derivedFlow(values);
  const flow = row.dia.flow;
  return flow === 'guided' || flow === 'headless' || flow === 'viewer' ? flow : 'viewer';
}

function readBool(row: Record<string, unknown> | null, key: string, fallback: boolean): boolean {
  if (!row || !(key in row)) return fallback;
  return row[key] === true;
}

/**
 * The `checkout` row, with absent fields filled from the old keys.
 * Pure: `env` is accepted so a caller can pass the process environment, and
 * nothing in it is read. `COTO_REAL_ENABLED` in particular is ignored.
 */
export function checkoutConfig(values: Record<string, unknown>, _env: NodeJS.ProcessEnv = process.env): CheckoutConfig {
  const raw = values.checkout;
  if (raw !== undefined && raw !== null && !isRecord(raw)) {
    return {
      dia: { mode: 'off', flow: 'viewer', reason: 'bad_config', homeMinimumCentavos: DIA_FLOOR_WHEN_ABSENT },
      coto: {
        mode: 'off',
        reason: 'bad_config',
        homeMinimumCentavos: COTO_FLOOR_WHEN_ABSENT,
        operatorWaitMinutes: OPERATOR_WAIT_DEFAULT_MINUTES,
      },
      mockFail: flagOn(values, 'sandbox_mock_fail'),
      dualDemo: false,
      caps: { dia: { ...ZERO_CAPS }, coto: { ...ZERO_CAPS } },
    };
  }
  const row = isRecord(raw) ? raw : null;
  const capsRaw = row && isRecord(row.caps) ? row.caps : null;
  const diaChain = row && 'dia' in row ? row.dia : undefined;
  const cotoChain = row && 'coto' in row ? row.coto : undefined;
  return {
    dia: {
      ...readDia(row, values),
      flow: readFlow(row, values),
      homeMinimumCentavos: readHomeFloor(diaChain, DIA_FLOOR_WHEN_ABSENT),
    },
    coto: {
      ...readCoto(row, values),
      homeMinimumCentavos: readHomeFloor(cotoChain, COTO_FLOOR_WHEN_ABSENT),
      operatorWaitMinutes: readOperatorWait(cotoChain),
    },
    mockFail: readBool(row, 'mock_fail', flagOn(values, 'sandbox_mock_fail')),
    dualDemo: readBool(row, 'dual_demo', flagOn(values, 'chat_dual_checkout_demo')),
    caps: {
      dia: readCaps(capsRaw ? capsRaw.dia : undefined),
      coto: readCaps(capsRaw ? capsRaw.coto : undefined),
    },
  };
}

/** The object a first `checkout` write stores when the row does not exist yet. */
export function derivedCheckoutValue(values: Record<string, unknown>): Record<string, unknown> {
  const diaMode = derivedDiaMode(values);
  const coto = derivedCoto(values);
  return {
    dia: { mode: diaMode, flow: derivedFlow(values) },
    coto: { mode: coto.mode },
    mock_fail: flagOn(values, 'sandbox_mock_fail'),
    dual_demo: flagOn(values, 'chat_dual_checkout_demo'),
    caps: {
      coto: { ...ZERO_CAPS },
      dia: { ...ZERO_CAPS },
    },
  };
}

export function validateCheckout(value: unknown): { ok: true } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: 'checkout must be a JSON object' };
  if ('dia' in value) {
    if (!isRecord(value.dia)) return { ok: false, error: 'checkout.dia must be an object' };
    if ('mode' in value.dia && !DIA_MODES.includes(value.dia.mode as DiaCheckoutMode)) {
      return { ok: false, error: 'dia.mode must be off, mock, dry_run, self or operator' };
    }
    if ('flow' in value.dia && !FLOWS.includes(value.dia.flow as ManualCheckoutFlow)) {
      return { ok: false, error: 'dia.flow must be viewer, guided or headless' };
    }
    if ('home_minimum_centavos' in value.dia && !isHomeFloor(value.dia.home_minimum_centavos)) {
      return { ok: false, error: 'dia.home_minimum_centavos must be a non-negative integer' };
    }
  }
  if ('coto' in value) {
    if (!isRecord(value.coto)) return { ok: false, error: 'checkout.coto must be an object' };
    if ('mode' in value.coto && !COTO_MODES.includes(value.coto.mode as CotoCheckoutMode)) {
      return { ok: false, error: 'coto.mode must be off, mock or operator' };
    }
    if ('home_minimum_centavos' in value.coto && !isHomeFloor(value.coto.home_minimum_centavos)) {
      return { ok: false, error: 'coto.home_minimum_centavos must be a non-negative integer' };
    }
    if ('operator_wait_minutes' in value.coto && !isOperatorWaitMinutes(value.coto.operator_wait_minutes)) {
      return { ok: false, error: 'coto.operator_wait_minutes must be an integer from 5 to 60' };
    }
  }
  if ('mock_fail' in value && typeof value.mock_fail !== 'boolean') {
    return { ok: false, error: 'mock_fail must be true or false' };
  }
  if ('dual_demo' in value && typeof value.dual_demo !== 'boolean') {
    return { ok: false, error: 'dual_demo must be true or false' };
  }
  if ('caps' in value) {
    const capsError = validateCaps(value.caps);
    if (capsError) return { ok: false, error: capsError };
  }
  return { ok: true };
}

function validateCaps(caps: unknown): string | null {
  if (!isRecord(caps)) return 'caps must be an object';
  for (const chain of ['dia', 'coto'] as const) {
    if (!(chain in caps)) continue;
    const block = caps[chain];
    if (!isRecord(block)) return `caps.${chain} must be an object`;
    for (const key of ['per_order_centavos', 'daily_centavos'] as const) {
      if (!(key in block)) continue;
      const amount = block[key];
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        return `caps.${chain}.${key} must be a non-negative number`;
      }
    }
  }
  return null;
}

function applyCheckoutPath(root: unknown, path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.');
  const clone: Record<string, unknown> = isRecord(root) ? { ...root } : {};
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const child = cursor[key];
    const next = isRecord(child) ? { ...child } : {};
    cursor[key] = next;
    cursor = next;
  }
  cursor[parts[parts.length - 1]!] = value;
  return clone;
}

/**
 * Writes one field of the `checkout` row and leaves the others in place.
 *
 * The row overrides `sandbox_mock`, `sandbox_mock_fail`,
 * `manual_checkout_enabled`, `manual_checkout_flow` and
 * `chat_dual_checkout_demo` for the field it sets. Fields the row does not
 * mention keep being read from those keys. The first write inserts the value
 * derived from the old keys with this change applied. A later write changes
 * only its path:
 * `insert … on conflict do update set value = jsonb_set(config.value, path, value, true)`.
 */
export async function writeCheckoutField(path: string, value: unknown, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!CHECKOUT_PATHS.includes(path)) throw new Error(`checkout.${path} is not a checkout field`);
  const values = await getConfig();
  const existing = isRecord(values.checkout) ? values.checkout : null;
  const inserted = applyCheckoutPath(derivedCheckoutValue(values), path, value);
  const next = existing ? applyCheckoutPath(existing, path, value) : inserted;
  const check = validateCheckout(next);
  if (!check.ok) throw new Error(check.error);
  const pgPath = `{${path.split('.').join(',')}}`;
  const sql = db(env);
  await sql`
    insert into config (key, value) values ('checkout', ${sql.json(inserted as never)})
    on conflict (key) do update set value = jsonb_set(config.value, ${pgPath}::text[], ${sql.json(value as never)}, true)`;
  cached = { at: Date.now(), values: { ...values, checkout: next } };
}

export function manualCheckoutFlow(values: Record<string, unknown>): ManualCheckoutFlow {
  return checkoutConfig(values).dia.flow;
}

/** Attached to a quote only for a wallet already admitted to manual checkout. */
export function memberFlow(admitted: boolean, values: Record<string, unknown>): ManualCheckoutFlow | undefined {
  return admitted ? manualCheckoutFlow(values) : undefined;
}

export interface SandboxFlags {
  /** Run checkouts on the in-process mock instead of the sandbox service. */
  mock: boolean;
  /** Make the mock's card come back declined (the refund path). */
  mockFail: boolean;
}

export async function sandboxFlags(chain: 'dia' | 'coto'): Promise<SandboxFlags> {
  const row = checkoutConfig(await getConfig());
  const parsed = chain === 'dia' ? row.dia : row.coto;
  return { mock: parsed.mode === 'mock' && !parsed.reason, mockFail: row.mockFail };
}

/**
 * `turnstile_disabled` in the config table. JSON `true` or the string `"true"`
 * skips the Turnstile widget and the human-token check. A missing row, false,
 * or an unread database leaves the gate on whatever the Turnstile env keys say.
 */
export async function turnstileDisabled(): Promise<boolean> {
  return flagOn(await getConfig(), 'turnstile_disabled');
}

/**
 * `chat_dual_compare` in the config table. JSON `true` or the string `"true"`
 * draws the in-chat Día vs Coto card. A missing row, false, or an unread
 * database leaves it off, so a deploy before the row is set changes nothing
 * the shopper sees. It is not a Worker variable.
 */
export async function chatDualCompareEnabled(): Promise<boolean> {
  return flagOn(await getConfig(), 'chat_dual_compare');
}

/**
 * Dual mock pay from `checkout.dual_demo`, and only while both chains resolve
 * to mock. `chat_dual_checkout_demo` is read only while that field is missing.
 * A missing row, false, or an unread database leaves it off. It is not a
 * Worker variable.
 */
export async function chatDualCheckoutDemoEnabled(): Promise<boolean> {
  const row = checkoutConfig(await getConfig());
  return row.dualDemo && row.dia.mode === 'mock' && !row.dia.reason && row.coto.mode === 'mock' && !row.coto.reason;
}

export interface RetailerSearchConfig {
  /** Search / compare seed order. Defaults to Día then Coto. */
  order: Array<'dia' | 'coto'>;
  enabled: { dia: boolean; coto: boolean };
}

const DEFAULT_RETAILER_SEARCH: RetailerSearchConfig = {
  order: ['dia', 'coto'],
  enabled: { dia: true, coto: true },
};

/**
 * `retailer_search` in the config table. Shape `{ order, enabled }`.
 * Missing or malformed → Día then Coto, both on. `enabled.dia=false` is
 * rejected by the CLI; the reader still returns the stored value so a bad
 * row is visible. Order affects the agent banner and the compare seed.
 */
export function retailerSearch(values: Record<string, unknown>): RetailerSearchConfig {
  const raw = values.retailer_search;
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_RETAILER_SEARCH, enabled: { ...DEFAULT_RETAILER_SEARCH.enabled } };
  const orderRaw = (raw as { order?: unknown }).order;
  const enabledRaw = (raw as { enabled?: unknown }).enabled;
  const order: Array<'dia' | 'coto'> = [];
  if (Array.isArray(orderRaw)) {
    for (const item of orderRaw) {
      if ((item === 'dia' || item === 'coto') && !order.includes(item)) order.push(item);
    }
  }
  if (order.length === 0) order.push(...DEFAULT_RETAILER_SEARCH.order);
  const enabled = {
    dia: enabledRaw && typeof enabledRaw === 'object' && (enabledRaw as { dia?: unknown }).dia === false ? false : true,
    coto: enabledRaw && typeof enabledRaw === 'object' && (enabledRaw as { coto?: unknown }).coto === false ? false : true,
  };
  return { order, enabled };
}

export async function getRetailerSearch(): Promise<RetailerSearchConfig> {
  return retailerSearch(await getConfig());
}

/**
 * Which testnet USDC the balance line names. Checkout, the escrow and the
 * faucet stay on the mock token under either value.
 *
 * `"circle"` is the only Circle reading. A missing key, a missing table, no
 * database, or any other JSON value reads as mock — the same conservative
 * direction as the other flags. The two keys are independent: a signed-in
 * request never looks at the guest row, and the other way around.
 */
export type UsdcSource = 'mock' | 'circle';

export function usdcSource(values: Record<string, unknown>, signedIn: boolean): UsdcSource {
  const key = signedIn ? 'usdc_source_signed_in' : 'usdc_source_guest';
  return values[key] === 'circle' ? 'circle' : 'mock';
}

/**
 * Mainnet never consults the flag, even when the stored values are `"circle"`.
 * Testnet uses `usdcSource` for the session that is asking.
 */
export function usdcLineSource(
  network: 'testnet' | 'mainnet',
  values: Record<string, unknown>,
  signedIn: boolean,
): UsdcSource {
  if (network !== 'testnet') return 'mock';
  return usdcSource(values, signedIn);
}

/** The session's source. A failed config read is `getConfig`'s warn, then mock. */
export async function getUsdcSource(signedIn: boolean): Promise<UsdcSource> {
  return usdcSource(await getConfig(), signedIn);
}

/** Test-only. A null cache makes the next read hit the table (or read as off). */
export function __setConfigForTests(values: Record<string, unknown> | null, now = Date.now()): void {
  cached = values === null ? null : { at: now, values };
}
