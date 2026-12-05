/**
 * Start a Día operator order. The shopper's Día login is not read and is not
 * sent. The worker signs in with the claimed account.
 */
import { checkoutConfig, getConfig } from '../config.ts';
import { fulfillmentFor, operatorAvailable, storedFulfillmentRunnable } from './mode.ts';
import { acquire, type AcquireResult } from './operator-pool.ts';
import { fetchOperatorAccountIds, startDiaOperatorJob, type SandboxItem } from './sandbox.ts';
import { checkoutStore, type CheckoutRecord } from './store.ts';
import { DEFAULT_TIMEOUT_SECS } from '../order.ts';
import type { StatusResponse } from './types.ts';

type StartOrder = { buyer: string; status: string; amount: bigint; basketHash: string; deadline?: number };

export interface DiaStartDeps {
  readOrder: (orderId: string) => Promise<StartOrder | null>;
  giveBack: (orderId: string, order: StartOrder) => Promise<string>;
  startJob?: typeof startDiaOperatorJob;
}

function goodsOf(rec: CheckoutRecord): number {
  let total = 0;
  for (const line of rec.lines) {
    const value = Number(line.lineTotal);
    if (Number.isFinite(value)) total += value;
  }
  return total > 0 ? total : rec.lockCentavos ?? 0;
}

function shopping(rec: CheckoutRecord, error: string | null = null, queuePosition?: number): Response {
  const queued = typeof queuePosition === 'number';
  const res: StatusResponse = {
    orderId: rec.orderId,
    stage: rec.outcome === 'refunded' ? 'refunded' : 'shopping',
    phase: queued ? 'queued' : (rec.phase ?? null),
    payment: rec.payment ?? null,
    storeOrderId: rec.storeOrderId ?? null,
    openSig: rec.openSig ?? null,
    closeSig: rec.closeSig ?? null,
    handoffUrl: null,
    amountDisplay: (rec.amountCents / 100).toFixed(2),
    error: error ?? rec.error ?? null,
    mode: rec.mode ?? null,
    alert: null,
    ...(rec.fulfillmentMode ? { fulfillmentMode: rec.fulfillmentMode.mode } : {}),
    ...(queued ? { queuePosition } : {}),
    ...(typeof rec.lockCentavos === 'number' ? { approvedCentavos: rec.lockCentavos } : {}),
    ...(typeof rec.chargedTotalCentavos === 'number' ? { chargedTotalCentavos: rec.chargedTotalCentavos } : {}),
    ...(rec.resultCode ? { code: rec.resultCode } : {}),
  };
  return Response.json(res, { headers: { 'cache-control': 'no-store' } });
}

async function refundLocked(rec: CheckoutRecord, deps: DiaStartDeps): Promise<Response> {
  let order = await deps.readOrder(rec.orderId);
  for (let i = 0; !order && i < 4; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    order = await deps.readOrder(rec.orderId);
  }
  if (order && order.status === 'open' && order.buyer === rec.buyer) {
    rec.closeSig = await deps.giveBack(rec.orderId, order);
  }
  rec.outcome = 'refunded';
  rec.error = 'Esta compra ya no se puede hacer. Devolvimos el pago.';
  await checkoutStore().set(rec);
  return shopping(rec, rec.error);
}

async function reportedIds(): Promise<readonly string[]> {
  if ((process.env.SANDBOX_URL ?? '').trim()) {
    try {
      return await fetchOperatorAccountIds();
    } catch (err) {
      console.error('[checkout] accounts', err instanceof Error ? err.name : 'fetch');
      return [];
    }
  }
  const { reportedSnapshot } = await import('./operator-pool.ts');
  return reportedSnapshot();
}

function itemsOf(rec: CheckoutRecord): SandboxItem[] {
  return rec.lines.map((line) => ({ name: line.name, quantity: line.quantity, sku: line.skuId }));
}

async function launch(rec: CheckoutRecord, deps: DiaStartDeps, deadlineMs: number): Promise<Response> {
  const goods = goodsOf(rec);
  const provision = rec.shippingProvisionCentavos ?? 0;
  const startJob = deps.startJob ?? startDiaOperatorJob;
  try {
    rec.jobId = await startJob(rec.orderId, itemsOf(rec), {
      fulfillment: rec.fulfillment === 'pickup' ? 'pickup' : 'home',
      city: rec.city ?? rec.resolvedAddress?.city,
      ...(rec.resolvedAddress ? { delivery: rec.resolvedAddress } : {}),
      accountId: rec.operatorAccountId ?? '',
      capRemainingCentavos: rec.operatorCapRemaining ?? 0,
      approvedGoodsCentavos: goods,
      shippingProvisionCentavos: provision,
      lockedTotalCentavos: rec.lockCentavos ?? goods + provision,
      basketHash: rec.basketHash,
      escrowDeadline: Math.floor(deadlineMs / 1000),
    });
  } catch (err) {
    console.error('[checkout/start] dia', err instanceof Error ? err.message : 'start failed');
    rec.error = 'No pudimos arrancar la compra.';
    rec.jobId = 'none';
  }
  rec.phase = 'queued';
  rec.startedAt = Date.now();
  delete rec.operatorQueuedAt;
  await checkoutStore().set(rec);
  return shopping(rec);
}

/** Claim an account and start the worker. A second call with a job does not start another. */
export async function startDiaOperatorCheckout(rec: CheckoutRecord, deps: DiaStartDeps): Promise<Response> {
  if (rec.jobId) return shopping(rec);
  const row = checkoutConfig(await getConfig(), process.env);
  const current = fulfillmentFor('dia', { row, manualAvailable: true, operatorAvailable });
  if (rec.fulfillmentMode && !storedFulfillmentRunnable(rec.fulfillmentMode.mode, current)) {
    return refundLocked(rec, deps);
  }
  let order = await deps.readOrder(rec.orderId);
  for (let i = 0; !order && i < 4; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    order = await deps.readOrder(rec.orderId);
  }
  if (!order) return Response.json({ error: 'Todavía no vemos el pago en la red.' }, { status: 409 });
  if (order.buyer !== rec.buyer) return Response.json({ error: 'El pago no es de esta billetera.' }, { status: 403 });
  if (order.status !== 'open') return Response.json({ error: 'Ese pedido ya está cerrado.' }, { status: 409 });
  if (order.amount < BigInt(rec.amount)) return Response.json({ error: 'El monto bloqueado no alcanza.' }, { status: 409 });
  if (order.basketHash !== rec.basketHash) {
    return Response.json({ error: 'El changuito bloqueado no es el cotizado.' }, { status: 409 });
  }
  const deadlineMs = typeof order.deadline === 'number'
    ? order.deadline * 1000
    : rec.operatorDeadlineMs ?? rec.createdAt + DEFAULT_TIMEOUT_SECS * 1000;
  rec.operatorDeadlineMs = deadlineMs;
  rec.mode = 'live';
  const held: AcquireResult = await acquire('dia', rec.orderId, {
    reportedIds: await reportedIds(),
    now: Date.now(),
    deadlineMs,
    totalCentavos: goodsOf(rec),
    dailyCentavos: row.caps.dia.daily_centavos,
    chainOff: current.mode !== 'operator',
  });
  if (held.kind === 'refund') return refundLocked(rec, deps);
  if (held.kind === 'queued') {
    rec.operatorQueuedAt = rec.operatorQueuedAt ?? Date.now();
    delete rec.operatorAccountId;
    await checkoutStore().set(rec);
    return shopping(rec, null, held.position);
  }
  rec.operatorAccountId = held.accountId;
  rec.operatorCapRemaining = held.capRemainingCentavos;
  delete rec.operatorQueuedAt;
  await checkoutStore().set(rec);
  return launch(rec, deps, deadlineMs);
}
