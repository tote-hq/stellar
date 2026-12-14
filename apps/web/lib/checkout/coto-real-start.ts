/**
 * Starts the Railway Coto job after the shopper locked testnet USDC.
 * No Día login, no card, no demo job. Payment uses the card saved on the Coto account.
 */
import { cotoPricer } from '@changuito/mcp/compare';

import { checkoutConfig, getConfig } from '../config.ts';
import { DEFAULT_TIMEOUT_SECS } from '../order.ts';
import { readOrder, refundOrder } from './escrow-server.ts';
import { MISSING_CITY_COPY, cotoShopperBody } from './coto-real.ts';
import { fulfillmentFor, operatorAvailable, storedFulfillmentRunnable } from './mode.ts';
import {
  acquire as poolAcquire,
  capCentavos,
  queuePosition,
  release,
  reportedSnapshot,
  hydrateReported,
  type AcquireResult,
} from './operator-pool.ts';
import { fetchOperatorAccountIds, startCotoRealJob, type CotoRealDelivery, type SandboxItem } from './sandbox.ts';
import { baseFor, instanceUrls } from './sandbox-instances.ts';
import { checkoutStore, type CheckoutRecord } from './store.ts';
import { recordOrderEvent } from '../obs/order-events.ts';

type EscrowOrder = { buyer: string; status: string; amount: bigint; basketHash: string; deadline?: number };
type EscrowRead = (orderId: string) => Promise<EscrowOrder | null>;
type EscrowRefund = (orderId: string, order: EscrowOrder) => Promise<string>;
type JobStart = (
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
  },
) => Promise<string>;
type CatalogHit = { url?: string } | null;
type CatalogLookup = (skuId: string) => Promise<CatalogHit>;

let readEscrow: EscrowRead = (orderId) => readOrder(orderId);
let refundEscrow: EscrowRefund = (orderId, order) => refundOrder({ orderId, buyer: order.buyer });
let startReal: JobStart = (orderId, items, input) => startCotoRealJob(orderId, items, input);
let lookupProduct: CatalogLookup = (skuId) => cotoPricer().getProduct(skuId);
let acquire: typeof poolAcquire = poolAcquire;

/** Tests stub the chain read, the refund, the catalog lookup, the sandbox start and the pool acquire. Null restores all five. */
export function __setCotoRealStartForTests(
  next: {
    readOrder?: EscrowRead | null;
    refund?: EscrowRefund | null;
    starter?: JobStart | null;
    catalog?: CatalogLookup | null;
    acquire?: typeof poolAcquire | null;
  } | null,
): void {
  acquire = next?.acquire ?? poolAcquire;
  readEscrow = next?.readOrder ?? ((orderId) => readOrder(orderId));
  refundEscrow = next?.refund ?? ((orderId, order) => refundOrder({ orderId, buyer: order.buyer }));
  startReal = next?.starter ?? ((orderId, items, input) => startCotoRealJob(orderId, items, input));
  lookupProduct = next?.catalog ?? ((skuId) => cotoPricer().getProduct(skuId));
}

/** Exact catalog match only. A miss, a blank url, or a lookup error leaves the field out. */
async function catalogUrl(skuId: string): Promise<string | undefined> {
  const id = skuId.trim();
  if (!id) return undefined;
  try {
    const found = await lookupProduct(id);
    const url = found?.url?.trim();
    return url || undefined;
  } catch {
    return undefined;
  }
}

async function sandboxItems(lines: CheckoutRecord['lines']): Promise<SandboxItem[]> {
  return Promise.all(lines.map(async (line) => {
    const item: SandboxItem = { name: line.name, quantity: line.quantity, sku: line.skuId };
    const url = await catalogUrl(line.skuId);
    if (url) item.url = url;
    return item;
  }));
}

async function refundLocked(rec: CheckoutRecord): Promise<Response> {
  let order = await readEscrow(rec.orderId);
  for (let i = 0; !order && i < 4; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    order = await readEscrow(rec.orderId);
  }
  if (order && order.status === 'open' && order.buyer === rec.buyer) {
      rec.closeSig = await refundEscrow(rec.orderId, order);
    rec.outcome = 'refunded';
  } else if (order && (order.status === 'refunded' || order.status === 'settled')) {
    rec.outcome = order.status === 'settled' ? 'settled' : 'refunded';
  }
  if (rec.outcome !== 'settled') {
    rec.outcome = 'refunded';
    rec.error = 'Esta compra ya no se puede hacer. Devolvimos el pago.';
  }
  await checkoutStore().set(rec);
  const stage = rec.outcome === 'settled' ? 'done' : 'refunded';
  return Response.json(cotoShopperBody(rec, stage, null), { headers: { 'cache-control': 'no-store' } });
}

function ticketCentavos(rec: CheckoutRecord): number {
  let total = 0;
  for (const line of rec.lines) {
    const value = Number(line.lineTotal);
    if (Number.isFinite(value)) total += value;
  }
  return total;
}

async function reportedIds(): Promise<readonly string[]> {
  if (instanceUrls().length > 0) {
    try {
      const ids = await fetchOperatorAccountIds();
      await hydrateReported(ids);
      return ids;
    } catch (err) {
      console.error('[checkout] accounts', err instanceof Error ? err.name : 'fetch');
      return [];
    }
  }
  return reportedSnapshot();
}

/** A queued or refunded order is a response. `null` means an account is held and the job may start. */
async function gateOperator(rec: CheckoutRecord, deadlineMs: number): Promise<Response | null> {
  const row = checkoutConfig(await getConfig(), process.env);
  const current = fulfillmentFor('coto', { row, manualAvailable: true, operatorAvailable });
  // A cap of 0 (or unset, or NaN) refuses every operator order. The quote
  // already says so with a 400; an order that got past it still refunds here.
  if (capCentavos(row.caps.coto.per_order_centavos) === 0 || capCentavos(row.caps.coto.daily_centavos) === 0) {
    return refundLocked(rec);
  }
  const result = await acquire('coto', rec.orderId, {
    reportedIds: await reportedIds(),
    now: Date.now(),
    deadlineMs,
    totalCentavos: ticketCentavos(rec),
    dailyCentavos: row.caps.coto.daily_centavos,
    chainOff: current.mode !== 'operator',
  });
  for (const id of result.expiredOrderIds ?? []) {
    try {
      const waiting = await checkoutStore().get(id);
      if (waiting && !waiting.outcome && !waiting.jobId) await refundLocked(waiting);
    } catch (err) {
      console.error('[operator-pool] expired refund', err instanceof Error ? err.name : 'refund');
    }
  }
  return applyHold(rec, result);
}

async function applyHold(rec: CheckoutRecord, result: AcquireResult): Promise<Response | null> {
  if (result.kind === 'refund') {
    for (const id of result.orderIds) {
      if (id === rec.orderId) continue;
      const other = await checkoutStore().get(id);
      if (other && !other.outcome && !other.jobId) await refundLocked(other);
    }
    return refundLocked(rec);
  }
  if (result.kind === 'queued') {
    if (!rec.operatorQueuedAt) await recordOrderEvent(rec.orderId, 'account_queued', { count: result.position });
    rec.operatorQueuedAt = rec.operatorQueuedAt ?? Date.now();
    delete rec.operatorAccountId;
    await checkoutStore().set(rec);
    return Response.json(cotoShopperBody(rec, 'shopping', null, null, result.position), {
      headers: { 'cache-control': 'no-store' },
    });
  }
  if (rec.operatorAccountId !== result.accountId) {
    await recordOrderEvent(rec.orderId, 'account_acquired', { account: result.accountId });
  }
  rec.operatorAccountId = result.accountId;
  rec.operatorCapRemaining = result.capRemainingCentavos;
  delete rec.operatorQueuedAt;
  return null;
}

async function launchCotoJob(rec: CheckoutRecord, city: string): Promise<Response> {
  // A claimed account with no instance stays queued. Nothing is posted and nothing is charged.
  // No configured instance at all keeps the previous start path (the test stub, or the single URL check inside the job).
  if (rec.operatorAccountId && instanceUrls().length > 0) {
    const base = await baseFor(rec.operatorAccountId);
    if (!base) {
      rec.operatorQueuedAt = rec.operatorQueuedAt ?? Date.now();
      await checkoutStore().set(rec);
      const position = await queuePosition('coto', rec.orderId);
      return Response.json(cotoShopperBody(rec, 'shopping', null, null, position ?? undefined), {
        headers: { 'cache-control': 'no-store' },
      });
    }
  }
  const items = await sandboxItems(rec.lines);
  try {
    const goods = ticketCentavos(rec);
    const provision = rec.shippingProvisionCentavos ?? 0;
    const deadlineMs = rec.operatorDeadlineMs ?? rec.createdAt + DEFAULT_TIMEOUT_SECS * 1000;
    rec.jobId = await startReal(rec.orderId, items, {
      fulfillment: rec.fulfillment ?? 'home',
      city,
      ...(rec.resolvedAddress ? { delivery: rec.resolvedAddress } : {}),
      ...(rec.operatorAccountId
        ? { accountId: rec.operatorAccountId, capRemainingCentavos: rec.operatorCapRemaining ?? 0 }
        : {}),
      approvedGoodsCentavos: goods,
      shippingProvisionCentavos: provision,
      lockedTotalCentavos: rec.lockCentavos ?? goods + provision,
      basketHash: rec.basketHash,
      escrowDeadline: Math.floor(deadlineMs / 1000),
    });
  } catch (err) {
    if (err instanceof Error) {
      console.error('[checkout/start] coto', err.name, err.message.replace(/[\r\n]+/g, ' '));
      rec.resultCode = err.name;
      rec.resultMessage = err.message;
    } else {
      console.error('[checkout/start] coto', 'start failed');
    }
    rec.error = 'No pudimos arrancar la compra.';
    rec.jobId = 'none';
  }
  rec.phase = 'queued';
  rec.startedAt = Date.now();
  delete rec.operatorQueuedAt;
  await checkoutStore().set(rec);
  await recordOrderEvent(rec.orderId, 'job_started', {
    jobId: rec.jobId ?? null,
    account: rec.operatorAccountId ?? null,
    outcome: rec.jobId === 'none' ? 'start_failed' : 'started',
  });
  const shown = cotoShopperBody(rec, 'shopping', null);
  if (rec.jobId === 'none' && rec.error) shown.error = rec.error;
  return Response.json(shown, { headers: { 'cache-control': 'no-store' } });
}

/**
 * The escrow is open and the operator gate threw (config, pool, accounts).
 * Refund it. If the refund throws too, leave jobId none for the status poll
 * to refund. Either way the shopper gets JSON, never an empty 500 (#212).
 */
async function failedGate(rec: CheckoutRecord, err: unknown): Promise<Response> {
  console.error('[checkout/start] gate', err instanceof Error ? err.name : 'failed');
  try {
    return await refundLocked(rec);
  } catch (refundErr) {
    console.error('[checkout/start] gate refund', refundErr instanceof Error ? refundErr.name : 'failed');
    rec.jobId = 'none';
    rec.error = 'No pudimos arrancar la compra.';
    delete rec.outcome;
    try {
      await checkoutStore().set(rec);
    } catch (storeErr) {
      console.error('[checkout/start] gate store', storeErr instanceof Error ? storeErr.name : 'failed');
    }
    const shown = cotoShopperBody(rec, 'shopping', null);
    shown.error = rec.error;
    return Response.json(shown, { headers: { 'cache-control': 'no-store' } });
  }
}

/** Status poll of an order that is still waiting for an account. */
export async function advanceQueuedOperator(rec: CheckoutRecord): Promise<Response> {
  const deadlineMs = rec.operatorDeadlineMs ?? rec.createdAt + DEFAULT_TIMEOUT_SECS * 1000;
  const gate = await gateOperator(rec, deadlineMs);
  if (gate) return gate;
  const city = rec.city?.trim() || rec.resolvedAddress?.city?.trim() || '';
  return launchCotoJob(rec, city);
}

/**
 * Free the account after a terminal job the worker still knows about.
 * A margin failure on the next order refunds through the same path as a
 * checkout that can no longer run. `unknown` does not free the account.
 */
export async function applyOperatorRelease(
  accountId: string,
  orderId: string,
  outcome: string,
  chargedCentavos = 0,
  opts?: { now?: number; reportedIds?: readonly string[]; dailyCentavos?: number },
): Promise<void> {
  const row = checkoutConfig(await getConfig(), process.env);
  const result = await release(accountId, orderId, outcome, chargedCentavos, {
    now: opts?.now,
    reportedIds: opts?.reportedIds,
    dailyCentavos: opts?.dailyCentavos ?? row.caps.coto.daily_centavos,
  });
  for (const id of result.refundOrderIds) {
    const waiting = await checkoutStore().get(id);
    if (waiting && !waiting.outcome && !waiting.jobId) await refundLocked(waiting);
  }
}

export async function startCotoRealCheckout(rec: CheckoutRecord, openSig: string | undefined): Promise<Response> {
  if (rec.fulfillmentMode) {
    const row = checkoutConfig(await getConfig(), process.env);
    const current = fulfillmentFor('coto', { row, manualAvailable: true, operatorAvailable });
    if (!storedFulfillmentRunnable(rec.fulfillmentMode.mode, current)) {
      return refundLocked(rec);
    }
  }
  if (rec.fulfillment !== 'pickup' && !rec.resolvedAddress) {
    return Response.json({ error: 'Falta la dirección de esta compra.' }, { status: 400 });
  }
  const city = rec.city?.trim() || rec.resolvedAddress?.city?.trim() || '';
  if (!city) return Response.json({ error: MISSING_CITY_COPY }, { status: 400 });
  if (!rec.jobId) {
    let order = await readEscrow(rec.orderId);
    for (let i = 0; !order && i < 4; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      order = await readEscrow(rec.orderId);
    }
    if (!order) return Response.json({ error: 'Todavía no vemos el pago en la red.' }, { status: 409 });
    if (order.buyer !== rec.buyer) return Response.json({ error: 'El pago no es de esta billetera.' }, { status: 403 });
    if (order.status !== 'open') return Response.json({ error: 'Ese pedido ya está cerrado.' }, { status: 409 });
    if (order.amount < BigInt(rec.amount)) return Response.json({ error: 'El monto bloqueado no alcanza.' }, { status: 409 });
    if (order.basketHash !== rec.basketHash) {
      return Response.json({ error: 'El changuito bloqueado no es el cotizado.' }, { status: 409 });
    }
    rec.openSig = openSig ?? rec.openSig;
    rec.mode = 'live';
    await recordOrderEvent(rec.orderId, 'open_confirmed', { outcome: 'open' });
    if (rec.fulfillmentMode?.mode === 'operator') {
      const deadlineMs = typeof order.deadline === 'number'
        ? order.deadline * 1000
        : rec.operatorDeadlineMs ?? rec.createdAt + DEFAULT_TIMEOUT_SECS * 1000;
      rec.operatorDeadlineMs = deadlineMs;
      let gate: Response | null;
      try {
        gate = await gateOperator(rec, deadlineMs);
      } catch (err) {
        return failedGate(rec, err);
      }
      if (gate) return gate;
    }
    return launchCotoJob(rec, city);
  }
  return Response.json(cotoShopperBody(rec, 'shopping', null), { headers: { 'cache-control': 'no-store' } });
}
