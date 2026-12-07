/**
 * GET /api/checkout/status?orderId=…  ->  StatusResponse
 *
 * The checkout dialog polls this every few seconds. Each poll asks the
 * sandbox how far it got and, when the job is over (or the escrow deadline
 * has passed), closes the escrow:
 *
 *   - Día placed the order       -> settle: vault -> treasury, receipt on chain
 *   - store failed / not placed  -> refund: vault -> buyer
 *   - deadline passed while open -> refund: vault -> buyer
 *
 * "Store failed" includes a declined payment, a payment that was never tried
 * (the job carries no card) and a run that never reached payment.
 * A demo run stops at payment on purpose and still *settles* once it gets
 * there: the treasury takes the testnet USDC so the demo ends like a purchase,
 * and the receipt's basis is `demo-reached-payment`, not `sandbox-order-placed`.
 * The reply carries the cart link so the shopper finishes in Día.
 * The treasury keeps the USDC only when the store actually placed the order;
 * the receipt carries Día's order number.
 *
 * Idempotent by reading the chain first: a closed order is reported, never
 * closed again. Settle still passes the on-chain basket_hash, so a different
 * cart stays `BasketMismatch` on the contract.
 */
import { createHash } from 'node:crypto';

import { cotoDemoPayRecord, cotoRealRecord, settleBasis } from '../../../../lib/checkout/coto-guard.ts';
import { needsHumanBody } from '../../../../lib/admin/operator-console.ts';
import { adminStore } from '../../../../lib/admin/store.ts';
import { COTO_REAL_WAIT, cotoRealOutcome, cotoShopperBody, shopperCopy, shopperPrompt, shopperStatus, statusLeak, type ShopperPrompt } from '../../../../lib/checkout/coto-real.ts';
import { readOrder, refundOrder, settleOrder } from '../../../../lib/checkout/escrow-server.ts';
import { refundReason } from '../../../../lib/checkout/failure.ts';
import { checkoutAlert, operatorUnknownAlert, resolverFailureCode, resolverLogLine } from '../../../../lib/checkout/resolver-alert.ts';
import { advanceQueuedOperator, applyOperatorRelease } from '../../../../lib/checkout/coto-real-start.ts';
import { finishFromRecord, logOperatorRelease, pause, queuePosition, readAccount, releaseAllowed, sweepStale } from '../../../../lib/checkout/operator-pool.ts';
import { checkoutConfig, getConfig } from '../../../../lib/config.ts';
import { readJob } from '../../../../lib/checkout/sandbox.ts';
import { checkoutStore, type CheckoutRecord } from '../../../../lib/checkout/store.ts';
import type { StatusResponse } from '../../../../lib/checkout/types.ts';
import { readSessionUser, sessionMismatchResponse } from '../../../../lib/session-match.ts';
import { canonicalReceipt } from '../../../../lib/order.ts';
import { manualStatus, recordManualEvent, resolveManualFee, sandboxRequest } from '../../../../lib/checkout/manual-server.ts';
import { validManualEvent } from '../../../../lib/checkout/manual-policy.ts';
import { recoverOpenAttempt } from '../../../../lib/checkout/open-recovery.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** One close in flight per order per instance; the chain refuses a second anyway. */
const g = globalThis as { __chgClosing?: Set<string> };
const closing = (g.__chgClosing ??= new Set());

interface ReplyExtra {
  phase?: string;
  queuePosition?: number;
  challenge?: Record<string, unknown>;
  prompt?: ShopperPrompt | null;
}

function approvedCentavos(rec: CheckoutRecord): number | undefined {
  if (typeof rec.lockCentavos === 'number' && rec.lockCentavos >= 0) return rec.lockCentavos;
  return undefined;
}

function reply(
  rec: CheckoutRecord,
  stage: StatusResponse['stage'],
  note?: string | null,
  prompt?: ShopperPrompt | null,
  leak?: Record<string, unknown>,
  extra?: ReplyExtra,
): Response {
  const approved = rec.fulfillmentMode?.mode === 'operator' ? approvedCentavos(rec) : undefined;
  const shared = {
    ...(rec.fulfillmentMode ? { fulfillmentMode: rec.fulfillmentMode.mode } : {}),
    ...(typeof rec.chargedTotalCentavos === 'number' ? { chargedTotalCentavos: rec.chargedTotalCentavos } : {}),
    ...(approved != null ? { approvedCentavos: approved } : {}),
    ...(typeof extra?.queuePosition === 'number' ? { queuePosition: extra.queuePosition } : {}),
    ...(rec.resultCode ? { code: rec.resultCode } : {}),
  };
  if (cotoRealRecord(rec)) {
    const body = cotoShopperBody(rec, stage, note ?? null, prompt);
    Object.assign(body, shared);
    if (!body.fulfillmentMode) body.fulfillmentMode = 'operator';
    const shown = leak ? shopperStatus({ ...body, ...leak }) : body;
    return Response.json(shown, { headers: { 'cache-control': 'no-store' } });
  }
  const asked = extra?.prompt ?? prompt;
  const res: StatusResponse = {
    orderId: rec.orderId,
    stage,
    phase: extra?.phase ?? rec.phase ?? null,
    payment: rec.payment ?? null,
    storeOrderId: rec.storeOrderId ?? null,
    openSig: rec.openSig ?? null,
    closeSig: rec.closeSig ?? null,
    handoffUrl: stage === 'done' || stage === 'refunded' ? rec.handoffUrl : null,
    amountDisplay: (rec.amountCents / 100).toFixed(2),
    error: rec.error ?? null,
    mode: rec.mode ?? null,
    alert: stage === 'shopping' ? checkoutAlert(rec, Date.now()) : null,
    ...shared,
    ...(extra?.challenge ? { challenge: extra.challenge } : {}),
    ...(asked ? { prompt: asked } : {}),
  };
  return Response.json(res, { headers: { 'cache-control': 'no-store' } });
}

function queuedOperator(rec: CheckoutRecord): boolean {
  if (!rec.operatorQueuedAt) return false;
  if (cotoRealRecord(rec)) return true;
  return rec.fulfillmentMode?.mode === 'operator' && (rec.retailer === 'dia' || rec.retailer === 'coto');
}

/**
 * Release an account from a record that already names the outcome.
 * A row that is not busy with this order is left alone, so a second poll is safe.
 * `kind` is omitted on the path that already finished from the job.
 */
async function releaseRecorded(
  rec: CheckoutRecord,
  finish: { outcome: string; charged: number },
  kind: 'from_record' | 'order_closed' | null,
): Promise<void> {
  const accountId = rec.operatorAccountId;
  if (!accountId) return;
  const before = await readAccount(accountId);
  if (!before || before.status !== 'busy' || before.currentOrder !== rec.orderId) return;
  const caps = checkoutConfig(await getConfig(), process.env);
  const daily = rec.retailer === 'dia' ? caps.caps.dia.daily_centavos : caps.caps.coto.daily_centavos;
  await applyOperatorRelease(accountId, rec.orderId, finish.outcome, finish.charged, { dailyCentavos: daily });
  if (kind) logOperatorRelease(kind, accountId, rec.orderId);
}

/** Log an alert once per order, the first poll that sees it. No PII: lib/checkout/resolver-alert.ts. */
function noteAlert(rec: CheckoutRecord): void {
  const alert = checkoutAlert(rec, Date.now());
  if (!alert || rec.alertLogged === alert) return;
  rec.alertLogged = alert;
  console.error('[checkout/status]', JSON.stringify(resolverLogLine('checkout_alert', rec.orderId, alert, rec.closeFailures)));
}

export async function GET(req: Request): Promise<Response> {
  const user = await readSessionUser(req);
  if (!user.ok && user.mismatch) return sessionMismatchResponse(req);
  if (!user.ok) return Response.json({ error: 'Iniciá sesión.' }, { status: 401 });

  const orderId = new URL(req.url).searchParams.get('orderId') ?? '';
  if (!/^[0-9a-f]{64}$/.test(orderId)) return Response.json({ error: 'Pedido inválido.' }, { status: 400 });

  const store = checkoutStore();
  const rec = await store.get(orderId);
  if (!rec || rec.buyer !== user.address) return Response.json({ error: 'No encontramos ese pedido.' }, { status: 404 });
  if (rec.checkoutKind === 'manual_fee_v1') {
    let current = rec;
    try {
      current = await recoverOpenAttempt(rec);
      if (rec.jobId) {
        const result = await sandboxRequest(`/jobs/${rec.jobId}`);
        const event = result.ok ? await result.json() : null;
        if (validManualEvent(event) && event.order_id === rec.orderId && event.job_id === rec.jobId) {
          current = await recordManualEvent(event) ?? rec;
        }
      }
      await resolveManualFee(current);
    } catch { /* A lost worker is not proof of failure; durable outbox retries. */ }
    current = await store.get(rec.orderId) ?? current;
    return Response.json(manualStatus(current), { headers: { 'cache-control': 'no-store' } });
  }

  if (rec.outcome) {
    const fromRecord = finishFromRecord(rec);
    if (fromRecord) await releaseRecorded(rec, fromRecord, 'from_record');
    return reply(rec, rec.outcome === 'settled' ? 'done' : 'refunded');
  }
  if (!rec.jobId && queuedOperator(rec)) {
    try {
      await sweepStale();
    } catch (err) {
      console.error('[checkout/status] sweep', err instanceof Error ? err.name : 'sweep');
    }
  }
  if (!rec.jobId && cotoRealRecord(rec) && rec.operatorQueuedAt) {
    return advanceQueuedOperator(rec);
  }
  if (!rec.jobId && rec.operatorQueuedAt && rec.fulfillmentMode?.mode === 'operator' && rec.retailer === 'dia') {
    const position = await queuePosition('dia', rec.orderId);
    return reply(rec, 'shopping', null, null, undefined, {
      phase: 'queued',
      ...(typeof position === 'number' ? { queuePosition: position } : {}),
    });
  }
  if (!rec.jobId) return reply(rec, 'quoted');

  let finished: 'settle' | 'refund' | null = null;
  let operatorFinish: { outcome: string; charged: number } | null = null;
  let note: string | null = null;
  let prompt: ShopperPrompt | null = null;
  let leak: Record<string, unknown> | undefined;
  let diaExtra: ReplyExtra | undefined;
  if (rec.jobId === 'none') {
    finished = 'refund';
    if (cotoRealRecord(rec)) {
      rec.error = rec.error ?? shopperCopy(null);
      if (rec.operatorAccountId) operatorFinish = { outcome: 'not_attempted', charged: 0 };
    }
  } else {
    try {
      const job = await readJob(rec.jobId);
      rec.phase = job.phase;
      const chargedNow = job.result?.charged_total_centavos;
      if (typeof chargedNow === 'number' && Number.isSafeInteger(chargedNow) && chargedNow >= 0) {
        rec.chargedTotalCentavos = chargedNow;
      }
      if (typeof job.result?.code === 'string' && job.result.code) rec.resultCode = job.result.code;
      if (cotoRealRecord(rec)) {
        leak = statusLeak(job);
        const charged = job.result?.charged_total_centavos;
        if (typeof charged === 'number' && Number.isSafeInteger(charged) && charged >= 0) {
          rec.chargedTotalCentavos = charged;
        }
        const decision = cotoRealOutcome({
          status: job.status,
          payment: job.result?.payment ?? null,
          storeOrderId: job.result?.store_order_id ?? null,
        });
        if (job.status === 'running' && job.phase === 'needs_human') {
          note = COTO_REAL_WAIT;
          try {
            await adminStore().notifyOnce('needs_human', rec.orderId, needsHumanBody(job.challenge?.kind));
          } catch (err) {
            console.error('[checkout/status] notify', err instanceof Error ? err.name : 'insert');
          }
        }
        if (job.status === 'running' && job.phase === 'needs_shopper' && job.prompt?.label) {
          const asked = shopperPrompt({
            label: job.prompt.label,
            fieldRef: job.prompt.fieldRef ?? null,
            options: job.prompt.options ?? null,
          });
          if (asked) {
            prompt = asked;
            try {
              await adminStore().notifyOnce('needs_shopper', rec.orderId, asked.label);
              await adminStore().openPrompt({
                orderId: rec.orderId,
                label: asked.label,
                fieldRef: asked.fieldRef,
                options: asked.options,
                source: 'agent',
              });
            } catch (err) {
              console.error('[checkout/status] prompt', err instanceof Error ? err.name : 'insert');
            }
          }
        }
        const lost = job.error === 'job lost (sandbox restarted)';
        const terminal = job.status === 'done' || job.status === 'failed';
        if (decision === 'hold') {
          rec.payment = 'unknown';
          if (rec.operatorAccountId) {
            try {
              await pause(rec.operatorAccountId, 'unknown_outcome');
            } catch (err) {
              console.error('[checkout/status] pause', err instanceof Error ? err.name : 'pause');
            }
          }
          const unknown = operatorUnknownAlert(rec);
          if (unknown) {
            rec.unknownAlerted = true;
            console.error('[checkout/status]', JSON.stringify(resolverLogLine('checkout_alert', rec.orderId, unknown)));
          }
        } else if (rec.operatorAccountId && releaseAllowed({ jobTerminal: terminal, jobKnown: !lost }) && decision !== 'wait') {
          const payment = job.result?.payment;
          const paymentText = String(payment ?? '');
          operatorFinish = {
            outcome: paymentText === 'unknown' ? 'unknown' : decision === 'settle' ? 'placed' : (payment ?? 'not_attempted'),
            charged: typeof job.result?.charged_total_centavos === 'number' ? job.result.charged_total_centavos : 0,
          };
        }
        if (decision === 'settle') {
          finished = 'settle';
          rec.storeOrderId = job.result?.store_order_id ?? undefined;
          rec.payment = 'placed';
        } else if (decision === 'refund') {
          finished = 'refund';
          rec.payment = job.result?.payment ?? 'not_attempted';
          const failedLine = job.result?.failed_line;
          rec.error = shopperCopy(
            job.result?.code,
            job.result?.payment,
            typeof failedLine === 'string' ? failedLine : undefined,
          );
        } else if (decision !== 'hold') {
          // The pending row is the question this shopper answers, including one an operator asked in another phase.
          try {
            const pending = await adminStore().pendingPrompt(rec.orderId);
            if (pending) {
              prompt = shopperPrompt({
                label: pending.label,
                fieldRef: pending.fieldRef,
                options: pending.options,
              });
            }
          } catch (err) {
            console.error('[checkout/status] prompt', err instanceof Error ? err.name : 'query');
          }
        }
      } else if (job.status === 'done' || job.status === 'failed') {
        rec.payment = job.result?.payment ?? 'not_attempted';
        // A Coto mock must not inherit the Día order form or the payment URL
        // the in-process mock stamps on every job. Those belong to Día.
        if (!cotoDemoPayRecord(rec)) rec.storeOrderForm = job.result?.cart?.orderFormId;
        // A demo run that reached payment is a finished order too: the
        // treasury takes the (testnet) USDC as it would for a placed one, so
        // the demo ends the way a purchase does. Its receipt says what it was.
        const demoComplete = rec.mode === 'demo' && job.status === 'done' && job.result?.reached_payment === true;
        if (rec.payment === 'unknown') {
          if (rec.operatorAccountId) {
            try {
              await pause(rec.operatorAccountId, 'unknown_outcome');
            } catch (err) {
              console.error('[checkout/status] pause', err instanceof Error ? err.name : 'pause');
            }
          }
          const unknown = operatorUnknownAlert(rec);
          if (unknown) {
            rec.unknownAlerted = true;
            console.error('[checkout/status]', JSON.stringify(resolverLogLine('checkout_alert', rec.orderId, unknown)));
          }
        } else if ((job.status === 'done' && rec.payment === 'placed') || demoComplete) {
          finished = 'settle';
          rec.storeOrderId = job.result?.store_order_id ?? undefined;
        } else {
          finished = 'refund';
          rec.error = refundReason({
            status: job.status,
            payment: rec.payment,
            mode: rec.mode,
            detail: job.result?.payment_detail,
            phase: job.phase,
          });
        }
        if (
          rec.operatorAccountId
          && rec.fulfillmentMode?.mode === 'operator'
          && rec.retailer === 'dia'
          && rec.payment !== 'unknown'
          && finished
        ) {
          const charged = job.result?.charged_total_centavos;
          operatorFinish = {
            outcome: finished === 'settle' ? 'placed' : (rec.payment ?? 'not_attempted'),
            charged: typeof charged === 'number' ? charged : 0,
          };
        }
      } else {
        const visible = shopperStatus({ challenge: job.challenge, prompt: job.prompt });
        const challenge = visible.challenge && typeof visible.challenge === 'object'
          ? visible.challenge as Record<string, unknown>
          : undefined;
        const asked = job.prompt?.label
          ? shopperPrompt({
            label: job.prompt.label,
            fieldRef: job.prompt.fieldRef ?? null,
            options: job.prompt.options ?? null,
          })
          : null;
        diaExtra = {
          ...(challenge ? { challenge } : {}),
          ...(asked ? { prompt: asked } : {}),
        };
        if (asked) prompt = asked;
      }
    } catch (err) {
      // A sandbox we cannot reach is not yet a failed job; keep polling. The
      // deadline path below still refunds once the escrow expires.
      console.error('[checkout/status] sandbox', err);
    }
  }

  // Read the chain before deciding to wait: an open order past its deadline
  // refunds even while the sandbox is still running or unreachable.
  let order = await readOrder(orderId);
  // An unknown press is not refunded when the escrow deadline passes. The buyer
  // can still refund on chain after that deadline; this route does not.
  if (!finished && rec.payment !== 'unknown' && order?.status === 'open' && order.deadline <= Math.floor(Date.now() / 1000)) {
    finished = 'refund';
    rec.error = rec.error ?? 'El pedido venció; el USDC vuelve a tu billetera.';
  }
  // The sandbox can lose the job after another isolate already closed the escrow.
  // The chain status is the record; an unknown payment stays locked.
  if (!finished && rec.payment !== 'unknown' && order && order.status !== 'open') {
    finished = order.status === 'settled' ? 'settle' : 'refund';
  }

  if (!finished || closing.has(orderId)) {
    noteAlert(rec);
    await store.set(rec);
    return reply(rec, 'shopping', note, prompt, leak, diaExtra);
  }

  if (cotoRealRecord(rec)) {
    try {
      await adminStore().notifyOnce(
        finished === 'settle' ? 'placed' : 'failed',
        rec.orderId,
        finished === 'settle' ? 'El pedido quedó hecho.' : 'El pedido no se completó.',
      );
    } catch (err) {
      console.error('[checkout/status] notify', err instanceof Error ? err.name : 'insert');
    }
  }

  closing.add(orderId);
  try {
    order = order ?? await readOrder(orderId);
    if (!order) throw new Error('order account missing');
    if (order.status === 'open') {
      if (finished === 'settle') {
        const receipt =
          canonicalReceipt({
            orderId,
            buyer: order.buyer,
            basketHash: order.basketHash,
            amountUnits: order.amount.toString(),
            settledAt: new Date().toISOString(),
          }).replace('basis|buyer-confirmed', settleBasis(rec)) +
          `job|${rec.jobId}\norderform|${rec.storeOrderForm ?? ''}\nstore-order|${rec.storeOrderId ?? ''}\n`;
        // basketHash comes from the on-chain order, never from a re-quoted cart.
        rec.closeSig = await settleOrder(order, createHash('sha256').update(receipt).digest());
      } else {
        rec.closeSig = await refundOrder(order);
      }
      rec.outcome = finished === 'settle' ? 'settled' : 'refunded';
    } else {
      rec.outcome = order.status === 'settled' ? 'settled' : 'refunded';
    }
    await store.set(rec);
    const finish = operatorFinish ?? finishFromRecord(rec);
    if (finish) await releaseRecorded(rec, finish, operatorFinish ? null : 'from_record');
    return reply(rec, rec.outcome === 'settled' ? 'done' : 'refunded');
  } catch (err) {
    let closed: Awaited<ReturnType<typeof readOrder>> = null;
    try {
      closed = await readOrder(orderId);
    } catch (readErr) {
      console.error('[checkout/status] escrow', readErr instanceof Error ? readErr.name : 'read');
    }
    // OrderClosed (#5) from a racing poll: the escrow is already closed. That is
    // not a close failure, and the account still has to leave this order.
    if (closed && closed.status !== 'open') {
      rec.outcome = closed.status === 'settled' ? 'settled' : 'refunded';
      await store.set(rec);
      const finish = operatorFinish ?? finishFromRecord(rec);
      if (finish) await releaseRecorded(rec, finish, 'order_closed');
      return reply(rec, rec.outcome === 'settled' ? 'done' : 'refunded');
    }
    rec.closeFailures = (rec.closeFailures ?? 0) + 1;
    console.error('[checkout/status]', JSON.stringify(resolverLogLine('resolver_close_failed', orderId, resolverFailureCode(err), rec.closeFailures)));
    noteAlert(rec);
    await store.set(rec);
    return reply(rec, 'shopping');
  } finally {
    closing.delete(orderId);
  }
}
