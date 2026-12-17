/**
 * The client for services/sandbox: a Jev + Playwright worker on Railway that
 * logs into the shopper's Día account, fills its cart with the basket and
 * walks checkout.
 *
 *   POST {SANDBOX_URL}/jobs        { order_id, items, shopper }   -> { job_id }
 *   GET  {SANDBOX_URL}/jobs/{id}                                  -> SandboxJob
 *
 * `shopper` carries the shopper's Día login. A job may still carry a card in
 * the request body — the sandbox schema is unchanged — but this app no longer
 * sends one. A job with no card stops at the payment step and the order refunds.
 *
 * How a checkout runs is the `checkout` row in the `config` table, not an
 * environment variable. While that row, or the field a chain reads, is
 * missing, the old keys still decide: `sandbox_mock` selects the in-process
 * mock (~25s, a placed order, even when SANDBOX_URL is set) and
 * `sandbox_mock_fail` makes the mock's card come back declined. That is how
 * the escrow flow is exercised without a browser farm, and how a demo turns
 * the real sandbox off in seconds.
 * `npm run config -- set checkout '{"dia":{"mode":"mock"},"coto":{"mode":"mock"}}'`
 * writes the row; `mock_fail` on that row is the declined-card path. Neither
 * the row nor the old keys, and no SANDBOX_URL: checkout is off and every
 * locked order refunds.
 *
 * A wallet not on the shared card's member list gets the demo run instead
 * (`startJob(..., { demo: true })`): the same mock, whatever the flags say,
 * stopping at payment without paying, so the order refunds and the dialog
 * hands off to the cart link.
 *
 * The mock is stateless on purpose: the phase is derived from when the job
 * started, so it survives Next compiling each route into its own bundle.
 */

import { lastSession } from '../admin/account-screen.ts';
import { checkoutConfig, getConfig } from '../config.ts';
import { hasDatabase } from '../db.ts';
import { kvGet, kvSet } from '../kv.ts';
import { accountMap, baseFor, instanceUrls } from './sandbox-instances.ts';

export type SandboxPhase =
  | 'queued'
  | 'login'
  | 'delivery'
  | 'empty_cart'
  | 'shop'
  | 'checkout'
  | 'payment'
  | 'needs_human'
  | 'needs_shopper'
  | 'placed';

/** What the store answered to the card. Only `placed` settles the escrow. */
export type SandboxPayment = 'placed' | 'declined' | 'not_attempted' | 'error' | 'unknown';

/** Why a Coto operator job stopped for a person. `question` is the shopper's. */
export type ChallengeKind = 'otp' | 'bank_push' | 'captcha' | 'card' | 'question' | 'unknown';

/** Added on the worker job. `field_ref` never leaves the worker. */
export interface JobChallenge {
  id: string;
  kind: ChallengeKind;
  audience: 'shopper' | 'operator';
  expires_at: number;
  label: string;
  field_ref?: string | null;
  options?: { label: string; value: string; suggested?: boolean }[] | null;
  screenshot_url?: string | null;
}

export interface SandboxJob {
  job_id: string;
  /** #278: the job's bounded, sequenced event list. */
  events?: unknown[];
  status: 'queued' | 'running' | 'done' | 'failed';
  phase: SandboxPhase;
  /** Present when status is done or failed. */
  result?: {
    /** True when the job reached Día's card step. */
    reached_payment: boolean;
    payment?: SandboxPayment;
    /** One line from the store's answer, with known personal values redacted by the sandbox. */
    payment_detail?: string | null;
    /** Día's order number, or the Coto order id, when placed. */
    store_order_id?: string | null;
    /** Sandbox failure code. The shopper response maps it to Spanish and does not forward it. */
    code?: string | null;
    /** Product name of the line that could not be added. Shopper copy only; not a status field. */
    failed_line?: string;
    /** Store total actually charged, in centavos. Absent until the worker reports it. */
    charged_total_centavos?: number;
    items_added: number;
    cart?: {
      orderFormId?: string;
      value?: number;
      shipping_centavos?: number | null;
      items?: { name: string; quantity: number; price?: number }[];
    };
    final_url?: string;
    wall_s?: number;
    timings?: Record<string, number>;
  };
  error?: string;
  prompt?: {
    label: string;
    fieldRef?: string | null;
    options?: { label: string; value: string; suggested?: boolean }[] | null;
  };
  /** Present while the job is stopped for a person. Phases are unchanged. */
  challenge?: JobChallenge;
  /** Shopper status strips these. A current worker does not send them. */
  viewerUrl?: string;
  adminViewerUrl?: string;
  ticket?: string;
  /** Who drives the Coto operator browser. Absent outside a running coto_real job. */
  control?: 'agent' | 'human' | null;
  /** Milliseconds of the last control change. Absent when the log is empty. */
  since?: number | null;
  /** Stamp of the admin who took control. The admin route compares it and never returns it. */
  holder?: string | null;
  /** Phase where the job last stopped for a person. Admin only. */
  step?: string | null;
  /** State of a purchase an operator says they made by hand. Admin only. */
  finish?: string | null;
  /** The most the operator may pay: approved goods plus the shipping provision. Admin only. */
  limit_centavos?: number | null;
}

export interface SandboxItem {
  name: string;
  quantity: number;
  sku: string;
  /** Catalog page on www.coto.com.ar. Omitted when the catalog has none. */
  url?: string;
}

/** The card to pay with, as the sandbox's `Card` model takes it. Never logged; see the header. */
export interface SandboxCard {
  pan: string;
  cvv: string;
  exp_month: string;
  exp_year: string;
  holder: string;
  kind: 'debit' | 'credit';
}

/** The shopper's Día login and where to deliver. Never stored; see the header. */
export interface SandboxShopper {
  email: string;
  password: string;
  dni: string;
  postcode?: string;
  street?: string;
  number?: string;
  phone?: string;
  complement?: string;
}

/** The two `config` flags this client reads. Mirrors lib/config.ts `SandboxFlags`; kept here so tests need no db. */
export interface MockFlags {
  mock: boolean;
  mockFail: boolean;
}

export function sandboxMode(flags: MockFlags, env: NodeJS.ProcessEnv = process.env): 'remote' | 'mock' | 'off' {
  if (flags.mock) return 'mock';
  return env.SANDBOX_URL ? 'remote' : 'off';
}

const ACCOUNT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const JOB_BASE_TTL_SECONDS = 60 * 60 * 24;

function bearer(env: NodeJS.ProcessEnv) {
  return { 'content-type': 'application/json', authorization: `Bearer ${env.SANDBOX_TOKEN ?? ''}` };
}

/** x-chg-trace carries the order id to the sandbox (#278). A non-order id is not sent. */
export function traceHeader(trace: string | null | undefined): Record<string, string> {
  return typeof trace === 'string' && /^[0-9a-f]{64}$/.test(trace) ? { 'x-chg-trace': trace } : {};
}

function remote(env: NodeJS.ProcessEnv) {
  const base = env.SANDBOX_URL!.replace(/\/$/, '');
  return { base, headers: bearer(env) };
}

/** One map per process. Next compiles routes into separate bundles, so it lives on globalThis. */
function jobBases(): Map<string, string> {
  const g = globalThis as typeof globalThis & { __sandboxJobBase?: Map<string, string> };
  if (!g.__sandboxJobBase) g.__sandboxJobBase = new Map();
  return g.__sandboxJobBase;
}

/**
 * Poll, viewer, and control only receive the job id. The instance was chosen
 * at start, from the account the pool claimed. Another isolate reads the kv row.
 */
async function rememberJobBase(jobId: string, base: string): Promise<void> {
  jobBases().set(jobId, base);
  if (!hasDatabase()) return;
  try {
    await kvSet(`sandbox-job:${jobId}`, base, JOB_BASE_TTL_SECONDS);
  } catch (err) {
    console.error('[sandbox] job base', err instanceof Error ? err.name : 'write');
  }
}

async function recallJobBase(jobId: string): Promise<string | null> {
  const memory = jobBases().get(jobId);
  if (memory) return memory;
  if (!hasDatabase()) return null;
  try {
    const value = await kvGet(`sandbox-job:${jobId}`);
    return typeof value === 'string' && value ? value : null;
  } catch (err) {
    console.error('[sandbox] job base', err instanceof Error ? err.name : 'read');
    return null;
  }
}

/**
 * The instance that reports this account. A single configured instance is the
 * fallback: the worker still refuses an account it does not report. Two
 * instances and no report is no target, so the call is not sent to the other account.
 */
async function accountTarget(
  accountId: string,
  env: NodeJS.ProcessEnv,
): Promise<{ base: string; headers: { 'content-type': string; authorization: string } } | null> {
  const headers = bearer(env);
  const mapped = await baseFor(accountId, env);
  if (mapped) return { base: mapped, headers };
  const urls = instanceUrls(env);
  if (urls.length === 1) return { base: urls[0]!, headers };
  return null;
}

/**
 * A later call for a job uses the instance that created it. With more than
 * one instance and no remembered base, `SANDBOX_URL` is not a guess: that
 * instance can answer 404, and `readJob` would turn the 404 into a refund
 * while the other instance can still press Pay.
 */
async function jobTarget(
  jobId: string,
  env: NodeJS.ProcessEnv,
): Promise<{ base: string; headers: { 'content-type': string; authorization: string } } | null> {
  const headers = bearer(env);
  const remembered = await recallJobBase(jobId);
  if (remembered) return { base: remembered, headers };
  if (jobId.startsWith('acct-')) {
    const id = jobId.slice('acct-'.length);
    if (ACCOUNT_ID.test(id)) return accountTarget(id, env);
  }
  if (instanceUrls(env).length > 1) return null;
  if (!env.SANDBOX_URL) return null;
  return { base: env.SANDBOX_URL.replace(/\/$/, ''), headers };
}

/**
 * `demo` is the run for a wallet that is not on an admitted manual checkout
 * (lib/checkout/mode.ts): always the mock, whatever the flags
 * and SANDBOX_URL say, and it stops at the payment step instead of placing,
 * so the order refunds and the shopper finishes in Día from the cart link.
 * No Día login is needed for it, so `shopper` may be absent.
 */
export async function startJob(
  orderId: string,
  items: SandboxItem[],
  shopper: SandboxShopper | undefined,
  card: SandboxCard | undefined,
  flags: MockFlags,
  env: NodeJS.ProcessEnv = process.env,
  opts: { demo?: boolean } = {},
): Promise<string> {
  if (opts.demo) return `mock-h-${Date.now()}-${items.length}`;
  const mode = sandboxMode(flags, env);
  if (mode === 'off') throw new Error('checkout is off: no SANDBOX_URL and sandbox_mock is not on');
  if (mode === 'mock') {
    const fail = flags.mockFail ? 'f' : 'k';
    return `mock-${fail}-${Date.now()}-${items.length}`;
  }
  if (!shopper) throw new Error('a sandbox run needs the shopper\'s Día login');
  const { base, headers } = remote(env);
  const res = await fetch(`${base}/jobs`, {
    method: 'POST',
    headers: { ...headers, ...traceHeader(orderId) },
    body: JSON.stringify({ order_id: orderId, items, shopper, ...(card ? { card } : {}) }),
  });
  if (!res.ok) throw new Error(`sandbox answered ${res.status}`);
  const body = (await res.json()) as { job_id?: string };
  if (!body.job_id) throw new Error('sandbox returned no job_id');
  return body.job_id;
}

export interface CotoRealDelivery {
  postalCode: string;
  street: string;
  number?: string;
  city: string;
  complement?: string;
}

/** Sandbox body for a real Coto job. No Día login and no card. Payment uses the card saved on the Coto account. */
export function cotoRealJobBody(
  orderId: string,
  items: SandboxItem[],
  input: {
    fulfillment: 'home' | 'pickup';
    city: string;
    delivery?: CotoRealDelivery;
    accountId?: string;
    capRemainingCentavos?: number;
    approvedGoodsCentavos?: number;
    shippingProvisionCentavos?: number;
    lockedTotalCentavos?: number;
    basketHash?: string;
    escrowDeadline?: number;
    /** Screen-challenge wait, in milliseconds. Omitted when the caller has no config. */
    operatorWaitMs?: number;
  },
): {
  mode: 'coto_real';
  order_id: string;
  fulfillment: 'home' | 'pickup';
  city: string;
  items: { name: string; quantity: number; sku: string; url?: string }[];
  delivery?: CotoRealDelivery;
  account_id?: string;
  cap_remaining_centavos?: number;
  approved_goods_centavos?: number;
  shipping_provision_centavos?: number;
  locked_total_centavos?: number;
  basket_hash?: string;
  escrow_deadline?: number;
  operator_wait_ms?: number;
} {
  return {
    mode: 'coto_real',
    order_id: orderId,
    fulfillment: input.fulfillment,
    city: input.city,
    items: items.map((item) => {
      const row: { name: string; quantity: number; sku: string; url?: string } = {
        name: item.name,
        quantity: item.quantity,
        sku: item.sku,
      };
      if (item.url) row.url = item.url;
      return row;
    }),
    ...(input.delivery ? { delivery: input.delivery } : {}),
    ...(input.accountId ? { account_id: input.accountId } : {}),
    ...(input.capRemainingCentavos != null ? { cap_remaining_centavos: input.capRemainingCentavos } : {}),
    ...(input.approvedGoodsCentavos != null ? { approved_goods_centavos: input.approvedGoodsCentavos } : {}),
    ...(input.shippingProvisionCentavos != null ? { shipping_provision_centavos: input.shippingProvisionCentavos } : {}),
    ...(input.lockedTotalCentavos != null ? { locked_total_centavos: input.lockedTotalCentavos } : {}),
    ...(input.basketHash ? { basket_hash: input.basketHash } : {}),
    ...(input.escrowDeadline != null ? { escrow_deadline: input.escrowDeadline } : {}),
    ...(input.operatorWaitMs != null ? { operator_wait_ms: input.operatorWaitMs } : {}),
  };
}

/**
 * Ids a single instance reports. An id two instances both report is dropped,
 * so the pool never claims an account that has no one home.
 */
export async function fetchOperatorAccountIds(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const map = await accountMap(env);
  return [...map.keys()].sort();
}

export async function startCotoRealJob(
  orderId: string,
  items: SandboxItem[],
  input: {
    fulfillment: 'home' | 'pickup';
    city: string;
    delivery?: CotoRealDelivery;
    accountId?: string;
    capRemainingCentavos?: number;
    approvedGoodsCentavos?: number;
    shippingProvisionCentavos?: number;
    lockedTotalCentavos?: number;
    basketHash?: string;
    escrowDeadline?: number;
    operatorWaitMs?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const minutes = checkoutConfig(await getConfig(), env).coto.operatorWaitMinutes;
  let base: string;
  let headers: { 'content-type': string; authorization: string };
  if (input.accountId) {
    // The claimed account starts only on the instance that reports it.
    // No report means no POST, including when SANDBOX_URL still names another instance.
    const mapped = await baseFor(input.accountId, env);
    if (!mapped) throw new Error('checkout is off: no instance for this account');
    base = mapped;
    headers = bearer(env);
  } else if (env.SANDBOX_URL) {
    ({ base, headers } = remote(env));
  } else {
    throw new Error('checkout is off: no SANDBOX_URL');
  }
  const res = await fetch(`${base}/jobs`, {
    method: 'POST',
    headers: { ...headers, ...traceHeader(orderId) },
    body: JSON.stringify(cotoRealJobBody(orderId, items, {
      ...input,
      operatorWaitMs: input.operatorWaitMs ?? minutes * 60_000,
    })),
  });
  if (!res.ok) throw new Error(`sandbox answered ${res.status}`);
  const body = (await res.json()) as { job_id?: string };
  if (!body.job_id) throw new Error('sandbox returned no job_id');
  await rememberJobBase(body.job_id, base);
  return body.job_id;
}

/**
 * A Día operator job. No shopper login and no card: the worker signs in with
 * OPERATOR_DIA_<N>_* and pays with the card saved on that Día account.
 */
export async function startDiaOperatorJob(
  orderId: string,
  items: SandboxItem[],
  input: {
    fulfillment: 'home' | 'pickup';
    city?: string;
    delivery?: CotoRealDelivery;
    accountId: string;
    capRemainingCentavos?: number;
    approvedGoodsCentavos?: number;
    shippingProvisionCentavos?: number;
    lockedTotalCentavos?: number;
    basketHash?: string;
    escrowDeadline?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (!env.SANDBOX_URL) throw new Error('checkout is off: no SANDBOX_URL');
  const { base, headers } = remote(env);
  const res = await fetch(`${base}/jobs`, {
    method: 'POST',
    headers: { ...headers, ...traceHeader(orderId) },
    body: JSON.stringify({
      mode: 'dia_operator',
      order_id: orderId,
      fulfillment: input.fulfillment,
      items: items.map((item) => {
        const row: { name: string; quantity: number; sku: string; url?: string } = {
          name: item.name,
          quantity: item.quantity,
          sku: item.sku,
        };
        if (item.url) row.url = item.url;
        return row;
      }),
      account_id: input.accountId,
      ...(input.city ? { city: input.city } : {}),
      ...(input.delivery ? { delivery: input.delivery } : {}),
      ...(input.capRemainingCentavos != null ? { cap_remaining_centavos: input.capRemainingCentavos } : {}),
      ...(input.approvedGoodsCentavos != null ? { approved_goods_centavos: input.approvedGoodsCentavos } : {}),
      ...(input.shippingProvisionCentavos != null ? { shipping_provision_centavos: input.shippingProvisionCentavos } : {}),
      ...(input.lockedTotalCentavos != null ? { locked_total_centavos: input.lockedTotalCentavos } : {}),
      ...(input.basketHash ? { basket_hash: input.basketHash } : {}),
      ...(input.escrowDeadline != null ? { escrow_deadline: input.escrowDeadline } : {}),
    }),
  });
  if (!res.ok) throw new Error(`sandbox answered ${res.status}`);
  const body = (await res.json()) as { job_id?: string };
  if (!body.job_id) throw new Error('sandbox returned no job_id');
  return body.job_id;
}

/** Seconds into a mock job at which each phase begins. */
const MOCK_PLAN: [number, SandboxPhase][] = [
  [0, 'login'],
  [4, 'empty_cart'],
  [7, 'shop'],
  [15, 'checkout'],
  [20, 'payment'],
  [24, 'placed'],
];

function mockJob(jobId: string): SandboxJob {
  const [, flag, started, count] = jobId.split('-');
  const elapsed = (Date.now() - Number(started)) / 1000;
  let phase: SandboxPhase = 'login';
  for (const [at, p] of MOCK_PLAN) if (elapsed >= at) phase = p;
  const items = Number(count) || 0;

  if (phase !== 'placed') return { job_id: jobId, status: 'running', phase };
  // Demo: reached the payment step and stopped there on purpose. Never placed,
  // so the escrow refunds; the modal hands off to the cart link.
  if (flag === 'h') {
    return {
      job_id: jobId,
      status: 'done',
      phase: 'payment',
      result: {
        reached_payment: true,
        payment: 'not_attempted',
        payment_detail: 'demo: stopped at payment (not a card member)',
        store_order_id: null,
        items_added: items,
        cart: { orderFormId: `mock-orderform-${started}` },
        final_url: 'https://diaonline.supermercadosdia.com.ar/checkout/#/payment',
        wall_s: Math.round(elapsed),
      },
    };
  }
  const declined = flag === 'f';
  return {
    job_id: jobId,
    status: 'done',
    phase: declined ? 'payment' : 'placed',
    result: {
      reached_payment: true,
      payment: declined ? 'declined' : 'placed',
      payment_detail: declined ? 'mock: card declined (sandbox_mock_fail)' : 'mock: order placed',
      store_order_id: declined ? null : `mock-${started}`,
      items_added: items,
      cart: { orderFormId: `mock-orderform-${started}` },
      final_url: 'https://diaonline.supermercadosdia.com.ar/checkout/#/payment',
      wall_s: Math.round(elapsed),
    },
  };
}

export async function readJob(
  jobId: string,
  env: NodeJS.ProcessEnv = process.env,
  trace?: string | null,
): Promise<SandboxJob> {
  if (jobId.startsWith('mock-')) return mockJob(jobId);
  const target = await jobTarget(jobId, env);
  if (!target) {
    // A missing base with two instances is not a lost job. Returning `failed`
    // would refund while the other instance can still press Pay.
    if (instanceUrls(env).length > 1) throw new Error('sandbox job base unknown');
    throw new Error('checkout is off: no SANDBOX_URL');
  }
  const { base, headers } = target;
  const res = await fetch(`${base}/jobs/${encodeURIComponent(jobId)}`, {
    headers: { ...headers, ...traceHeader(trace) },
    cache: 'no-store',
  });
  // The worker keeps jobs in memory. A 404 means it restarted and this job
  // never pressed Pay: that is a failure, and the escrow refunds. A job that
  // already pressed Pay is not a 404; the worker answers payment unknown.
  if (res.status === 404) return { job_id: jobId, status: 'failed', phase: 'queued', error: 'job lost (sandbox restarted)' };
  if (!res.ok) throw new Error(`sandbox answered ${res.status}`);
  return (await res.json()) as SandboxJob;
}

export async function postCotoShopperAnswer(
  jobId: string,
  fieldRef: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const target = await jobTarget(jobId, env);
  if (!target) return false;
  const { base, headers } = target;
  const res = await fetch(`${base}/jobs/${encodeURIComponent(jobId)}/answer`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ field_ref: fieldRef, value }),
  });
  return res.ok;
}

export type RelayResult = 'accepted' | 'expired' | 'rejected';

/**
 * Forwards an operator one-time code to the worker. The code is the request
 * body only. It is not logged, not stored, and not returned: the caller gets
 * accepted, expired, or rejected.
 */
export async function relayOperatorCode(
  jobId: string,
  challengeId: string,
  code: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RelayResult> {
  const target = await jobTarget(jobId, env);
  if (!target) return 'rejected';
  const { base, headers } = target;
  let res: Response;
  try {
    res = await fetch(`${base}/jobs/${encodeURIComponent(jobId)}/challenge`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ challenge_id: challengeId, code }),
      cache: 'no-store',
    });
  } catch {
    return 'rejected';
  }
  if (!res.ok) return 'rejected';
  try {
    const body = (await res.json()) as { result?: unknown };
    if (body.result === 'accepted' || body.result === 'expired' || body.result === 'rejected') return body.result;
  } catch {
    return 'rejected';
  }
  return 'rejected';
}

export type ResumeResult = 'accepted' | 'rejected';

/**
 * Asks the worker to look at the page again. The bearer is the sandbox token.
 * The sandbox being off, or a failed call, throws: the admin route turns that
 * into rejected and does not invent a success.
 */
export async function resumeJob(
  jobId: string,
  env: NodeJS.ProcessEnv = process.env,
  adminId?: string,
): Promise<ResumeResult> {
  const target = await jobTarget(jobId, env);
  if (!target) throw new Error('checkout is off: no SANDBOX_URL');
  const { base, headers } = target;
  const admin = adminId && /^[0-9a-f]{12}$/.test(adminId) ? `?admin=${adminId}` : '';
  let res: Response;
  try {
    res = await fetch(`${base}/jobs/${encodeURIComponent(jobId)}/resume${admin}`, {
      method: 'POST',
      headers,
      cache: 'no-store',
    });
  } catch (err) {
    throw err instanceof Error ? err : new Error('sandbox resume failed');
  }
  if (!res.ok) throw new Error(`sandbox answered ${res.status}`);
  let body: { result?: unknown };
  try {
    body = (await res.json()) as { result?: unknown };
  } catch {
    throw new Error('sandbox resume failed');
  }
  if (body.result === 'accepted' || body.result === 'rejected') return body.result;
  throw new Error('sandbox resume failed');
}

export type ControlTarget = 'human' | 'agent';

/** What the admin control route is allowed to show. Never a job, a ticket, or a URL. */
export interface ControlResult {
  result: 'accepted' | 'rejected';
  control: 'agent' | 'human' | null;
  phase: string | null;
  since: number | null;
  /** Stamp of the admin who took control. The admin route compares it and never returns it. */
  holder: string | null;
}

/**
 * Asks the worker to give the browser to a person, or back to the agent.
 * The bearer is the sandbox token. The stamp is the same 12-hex admin id the
 * resume route sends. The sandbox being off, or a failed call, throws: the
 * admin route turns that into rejected and does not invent a success.
 */
export async function setControl(
  jobId: string,
  to: ControlTarget,
  env: NodeJS.ProcessEnv = process.env,
  stamp?: string,
): Promise<ControlResult> {
  const target = await jobTarget(jobId, env);
  if (!target) throw new Error('checkout is off: no SANDBOX_URL');
  const { base, headers } = target;
  const admin = stamp && /^[0-9a-f]{12}$/.test(stamp) ? `?admin=${stamp}` : '';
  let res: Response;
  try {
    res = await fetch(`${base}/jobs/${encodeURIComponent(jobId)}/control${admin}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to }),
      cache: 'no-store',
    });
  } catch (err) {
    throw err instanceof Error ? err : new Error('sandbox control failed');
  }
  if (!res.ok) throw new Error(`sandbox answered ${res.status}`);
  let body: { result?: unknown; control?: unknown; phase?: unknown; since?: unknown; holder?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new Error('sandbox control failed');
  }
  if (body.result !== 'accepted' && body.result !== 'rejected') throw new Error('sandbox control failed');
  return {
    result: body.result,
    control: body.control === 'agent' || body.control === 'human' ? body.control : null,
    phase: typeof body.phase === 'string' ? body.phase : null,
    since: typeof body.since === 'number' ? body.since : null,
    holder: typeof body.holder === 'string' ? body.holder : null,
  };
}

/**
 * Tells the worker that an operator bought this basket by hand. `accepted`
 * means it will check the number, not that the order exists: the answer comes
 * with the next job read. A failed call throws, as in `setControl`.
 */
export async function finishJob(
  jobId: string,
  orderNumber: string,
  env: NodeJS.ProcessEnv = process.env,
  stamp?: string,
): Promise<ResumeResult> {
  const target = await jobTarget(jobId, env);
  if (!target) throw new Error('checkout is off: no SANDBOX_URL');
  const admin = stamp && /^[0-9a-f]{12}$/.test(stamp) ? `?admin=${stamp}` : '';
  const res = await fetch(`${target.base}/jobs/${encodeURIComponent(jobId)}/finish${admin}`, {
    method: 'POST',
    headers: target.headers,
    body: JSON.stringify({ order_number: orderNumber }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`sandbox answered ${res.status}`);
  const body = (await res.json()) as { result?: unknown };
  return body.result === 'accepted' ? 'accepted' : 'rejected';
}

/** Origin of `SANDBOX_URL`, for the admin document's frame-src. Null when it is unset or not a URL. */
export function sandboxOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.SANDBOX_URL;
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

export interface CotoViewer {
  url: string;
  ticket: string;
  jobId: string;
}

/** How long the admin route waits for the sandbox screen before answering. */
export const COTO_VIEWER_FETCH_MS = 5_000;

export type CotoViewerFailure = 'closed' | 'unreachable';

export type CotoViewerOutcome =
  | { viewer: CotoViewer }
  | { viewer: null; reason: CotoViewerFailure };

/**
 * Signed while the operator still needs the Coto screen. Not stored.
 * A URL whose origin is not the instance that holds the job is dropped.
 * A timeout, an abort, or a network error is null.
 */
export async function readCotoViewer(
  jobId: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = COTO_VIEWER_FETCH_MS,
): Promise<CotoViewer | null> {
  const outcome = await readCotoViewerOutcome(jobId, env, timeoutMs);
  return outcome.viewer;
}

/** Same read as `readCotoViewer`, plus why a screen is missing. */
export async function readCotoViewerOutcome(
  jobId: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = COTO_VIEWER_FETCH_MS,
  adminId?: string,
): Promise<CotoViewerOutcome> {
  const target = await jobTarget(jobId, env);
  if (!target) return { viewer: null, reason: 'unreachable' };
  let expected: string;
  try {
    expected = new URL(target.base).origin;
  } catch {
    return { viewer: null, reason: 'unreachable' };
  }
  const { base, headers } = target;
  const admin = adminId && /^[0-9a-f]{12}$/.test(adminId) ? `?admin=${adminId}` : '';
  let res: Response;
  try {
    res = await fetch(`${base}/jobs/${encodeURIComponent(jobId)}/viewer${admin}`, {
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { viewer: null, reason: 'unreachable' };
  }
  // The sandbox answers 404 when the job is unknown to the sandbox.
  if (res.status === 404) return { viewer: null, reason: 'closed' };
  if (!res.ok) return { viewer: null, reason: 'unreachable' };
  let body: { url?: unknown; ticket?: unknown; job_id?: unknown };
  try {
    body = (await res.json()) as { url?: unknown; ticket?: unknown; job_id?: unknown };
  } catch {
    return { viewer: null, reason: 'unreachable' };
  }
  if (typeof body.url !== 'string' || typeof body.ticket !== 'string' || typeof body.job_id !== 'string') {
    return { viewer: null, reason: 'unreachable' };
  }
  try {
    if (new URL(body.url).origin !== expected) return { viewer: null, reason: 'unreachable' };
  } catch {
    return { viewer: null, reason: 'unreachable' };
  }
  return { viewer: { url: body.url, ticket: body.ticket, jobId: body.job_id } };
}

/** What the admin account-session route is allowed to show. Never a cookie, a credential, or a URL. */
export interface AccountSessionView {
  open: boolean;
  session: 'in' | 'out' | 'unknown';
  since: number | null;
  /** What a browser on this profile last showed. Only on a closed screen. */
  last?: { session: 'in' | 'out'; at: number };
}

export type AccountSessionResult =
  | { ok: true; view: AccountSessionView }
  | { ok: false; status: number };

/**
 * The worker's session body can carry more than the fields the console
 * shows. Anything else is dropped, and a session value that is not in, out,
 * or unknown becomes unknown, so a cookie or a URL cannot ride out on this object.
 */
function accountSessionView(body: unknown): AccountSessionView | null {
  if (!body || typeof body !== 'object') return null;
  const row = body as Record<string, unknown>;
  if (typeof row.open !== 'boolean') return null;
  const session = row.session === 'in' || row.session === 'out' ? row.session : 'unknown';
  const since = typeof row.since === 'number' && Number.isFinite(row.since) ? row.since : null;
  const last = row.open ? null : lastSession(row.last);
  return last ? { open: row.open, session, since, last } : { open: row.open, session, since };
}

async function accountSessionCall(
  accountId: string,
  method: 'GET' | 'POST' | 'DELETE',
  env: NodeJS.ProcessEnv,
): Promise<AccountSessionResult> {
  if (!ACCOUNT_ID.test(accountId)) return { ok: false, status: 422 };
  const target = await accountTarget(accountId, env);
  if (!target) return { ok: false, status: 503 };
  const { base, headers } = target;
  let res: Response;
  try {
    res = await fetch(`${base}/accounts/${encodeURIComponent(accountId)}/session`, {
      method,
      headers,
      cache: 'no-store',
    });
  } catch {
    return { ok: false, status: 503 };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status };
  }
  try {
    const view = accountSessionView(await res.json());
    if (!view) return { ok: false, status: 502 };
    return { ok: true, view };
  } catch {
    return { ok: false, status: 502 };
  }
}

/** Opens that account's persistent Coto profile. 409 when the profile lock is already held. */
export function openAccountSession(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AccountSessionResult> {
  return accountSessionCall(accountId, 'POST', env);
}

/** `{open, session, since}` from the worker. Nothing else. */
export function readAccountSession(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AccountSessionResult> {
  return accountSessionCall(accountId, 'GET', env);
}

/** Closes the profile browser and releases the worker's lock. */
export function closeAccountSession(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AccountSessionResult> {
  return accountSessionCall(accountId, 'DELETE', env);
}
