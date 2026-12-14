/**
 * POST /api/checkout/start { orderId, openSig?, dia: {email, password, dni}, address? }  ->  StatusResponse
 *
 * Called after the shopper's wallet sent `open`. The server believes the
 * chain, not the browser: the Order account must exist, belong to the cookie's
 * wallet, be open, lock at least the quoted amount and commit to the quoted
 * basket. Only then does the sandbox start spending effort on it.
 *
 * `dia` is the shopper's Día login: the sandbox buys in their account, so the
 * order is theirs and goes to their address. When the body has none, the
 * saved profile is decrypted here instead. Either way it goes to `startJob`
 * and is dropped — never written to the checkout record, never logged. A
 * password in a cache with a 24 hour expiry is still a password in a cache.
 *
 * A non-manual checkout runs the mode stored at quote (`fulfillmentMode`).
 * `sandbox_mock` is read only while that chain's mode is missing from the
 * `checkout` row (lib/checkout/mode.ts). Demo stops at payment, so the order
 * refunds and the modal hands off to the cart link. It needs no Día login.
 * The mock still reads the Día login. Neither path sends a card.
 *
 * Idempotent: a second call for an order that already has a job returns the
 * same status rather than starting a second job.
 */
import { readOrder as readChainOrder, refundOrder } from '../../../../lib/checkout/escrow-server.ts';
import { admitCotoRequest } from '../../../../lib/checkout/coto-admit.ts';
import { startCotoRealCheckout } from '../../../../lib/checkout/coto-real-start.ts';
import { startDiaOperatorCheckout } from '../../../../lib/checkout/dia-operator-start.ts';
import { cotoCheckoutBlocked, cotoDemoPayRecord, cotoRealRecord } from '../../../../lib/checkout/coto-guard.ts';
import { startJob as launchSandbox } from '../../../../lib/checkout/sandbox.ts';
import { readShopper } from '../../../../lib/checkout/shopper.ts';
import { checkoutMode, fulfillmentFor, operatorAvailable, storedFulfillmentRunnable } from '../../../../lib/checkout/mode.ts';
import { checkoutConfig, getConfig, sandboxFlags } from '../../../../lib/config.ts';
import { manualAvailable } from '../../../../lib/checkout/manual-server.ts';
import { getProfile } from '../../../../lib/profile.ts';
import type { SandboxShopper } from '../../../../lib/checkout/sandbox.ts';
import { checkoutStore } from '../../../../lib/checkout/store.ts';
import type { StatusResponse } from '../../../../lib/checkout/types.ts';
import { readSessionUser, sessionMismatchResponse } from '../../../../lib/session-match.ts';
import { startManual } from '../../../../lib/checkout/manual-start.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type StartOrder = { buyer: string; status: string; amount: bigint; basketHash: string };
let readOrder: (orderId: string) => Promise<StartOrder | null> = (orderId) => readChainOrder(orderId);
let refundEscrow: (orderId: string, order: StartOrder) => Promise<string> = (orderId, order) =>
  refundOrder({ orderId, buyer: order.buyer });
let startJob: typeof launchSandbox = launchSandbox;

/** Tests stub the chain read, the refund, and the sandbox start. Null restores all three. */
export function __setCheckoutStartForTests(next: {
  readOrder?: typeof readOrder | null;
  refund?: typeof refundEscrow | null;
  startJob?: typeof launchSandbox | null;
} | null): void {
  readOrder = next?.readOrder ?? ((orderId) => readChainOrder(orderId));
  refundEscrow = next?.refund ?? ((orderId, order) => refundOrder({ orderId, buyer: order.buyer }));
  startJob = next?.startJob ?? launchSandbox;
}

export async function POST(req: Request): Promise<Response> {
  try {
    return await postStart(req);
  } catch (err) {
    // A throw outside launchCotoJob used to be an empty 500. The log is the
    // error name and the message. The shopper JSON is one sentence.
    if (err instanceof Error) {
      console.error('[checkout/start]', err.name, err.message.replace(/[\r\n]+/g, ' '));
    } else {
      console.error('[checkout/start]', 'start failed');
    }
    return Response.json(
      { error: 'No pudimos arrancar la compra.', code: 'start_failed' },
      { status: 500, headers: { 'cache-control': 'no-store' } },
    );
  }
}

async function postStart(req: Request): Promise<Response> {
  const user = await readSessionUser(req);
  if (!user.ok && user.mismatch) return sessionMismatchResponse(req);
  if (!user.ok) return Response.json({ error: 'Iniciá sesión para pagar.' }, { status: 401 });

  const body = (await req.json().catch(() => null)) as {
    orderId?: unknown;
    openSig?: unknown;
    dia?: unknown;
    address?: unknown;
  } | null;
  const orderId = typeof body?.orderId === 'string' && /^[0-9a-f]{64}$/.test(body.orderId) ? body.orderId : null;
  if (!orderId) return Response.json({ error: 'Pedido inválido.' }, { status: 400 });

  const store = checkoutStore();
  const rec = await store.get(orderId);
  if (!rec || rec.buyer !== user.address) return Response.json({ error: 'No encontramos ese pedido.' }, { status: 404 });
  if (cotoRealRecord(rec)) {
    const openSig = typeof body?.openSig === 'string' ? body.openSig : undefined;
    if (rec.fulfillmentMode?.mode === 'operator') {
      const row = checkoutConfig(await getConfig(), process.env);
      const current = fulfillmentFor('coto', { row, manualAvailable: true, operatorAvailable });
      if (!storedFulfillmentRunnable(rec.fulfillmentMode.mode, current)) {
        return startCotoRealCheckout(rec, openSig);
      }
    }
    if (!(await admitCotoRequest(user.address))) {
      return Response.json({ error: 'Ese súper no se puede pagar desde acá.' }, { status: 400 });
    }
    return startCotoRealCheckout(rec, openSig);
  }
  if (rec.retailer === 'dia' && rec.fulfillmentMode?.mode === 'operator') {
    return startDiaOperatorCheckout(rec, { readOrder, giveBack: refundEscrow });
  }
  if (cotoCheckoutBlocked(rec.retailer) && !cotoDemoPayRecord(rec)) {
    return Response.json({ error: 'Ese súper no se puede pagar desde acá.' }, { status: 400 });
  }
  if (rec.checkoutKind === 'manual_fee_v1') return startManual(rec, body);

  if (!rec.jobId) {
    const cotoDemo = cotoDemoPayRecord(rec);
    const chain = cotoDemo || rec.retailer === 'coto' ? 'coto' : 'dia';
    const row = checkoutConfig(await getConfig(), process.env);
    const stored = rec.fulfillmentMode?.mode;
    let flags = await sandboxFlags(chain);
    let mode = cotoDemo ? rec.mode! : checkoutMode({ mock: flags.mock, manual: false });
    if (stored === 'mock' || stored === 'dry_run' || stored === 'self') {
      const manualOk = stored === 'self' ? await manualAvailable() : true;
      const current = fulfillmentFor(chain, { row, manualAvailable: manualOk, operatorAvailable });
      if (!storedFulfillmentRunnable(stored, current)) {
        let order = await readOrder(orderId);
        for (let i = 0; !order && i < 4; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          order = await readOrder(orderId);
        }
        if (order && order.status === 'open' && order.buyer === rec.buyer) {
          rec.closeSig = await refundEscrow(orderId, order);
        }
        rec.outcome = 'refunded';
        rec.error = 'Esta compra ya no se puede hacer. Devolvimos el pago.';
        await store.set(rec);
        return Response.json({
          orderId,
          stage: 'refunded',
          phase: null,
          payment: null,
          storeOrderId: null,
          openSig: rec.openSig ?? null,
          closeSig: rec.closeSig ?? null,
          handoffUrl: null,
          amountDisplay: (rec.amountCents / 100).toFixed(2),
          error: rec.error,
          mode: rec.mode ?? null,
          alert: null,
        });
      }
      // The quoted mode is the one that runs. A later row does not downgrade it.
      flags = { mock: stored === 'mock', mockFail: row.mockFail };
      mode = stored === 'mock' ? 'mock' : stored === 'self' ? 'live' : 'demo';
    }

    // A login typed into the modal wins for this one checkout; otherwise the
    // saved profile, decrypted here and nowhere else (lib/profile.ts). The
    // demo run never logs in, so it asks for neither. A Coto mock does not
    // log into Día either: the lines were priced from the catalog.
    let shopper: SandboxShopper | undefined;
    if (!cotoDemo && mode !== 'demo') shopper = readShopper(body?.dia, body?.address, rec.postalCode);
    if (!cotoDemo && mode !== 'demo' && !shopper) {
      try {
        shopper = readShopper(await getProfile(user.address), body?.address, rec.postalCode);
      } catch (err) {
        console.error('[checkout/start] profile', err instanceof Error ? err.name : 'read failed');
        return Response.json({ error: 'No pudimos leer tu perfil. Probá de nuevo en un rato.' }, { status: 503 });
      }
    }
    if (!cotoDemo && mode !== 'demo' && !shopper) {
      return Response.json({ error: 'Completá tu email, contraseña y DNI de Día.' }, { status: 400 });
    }
    // A just-confirmed transaction can lag one RPC node behind another.
    let order = await readOrder(orderId);
    for (let i = 0; !order && i < 4; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      order = await readOrder(orderId);
    }
    if (!order) return Response.json({ error: 'Todavía no vemos el pago en la red.' }, { status: 409 });
    if (order.buyer !== rec.buyer) return Response.json({ error: 'El pago no es de esta billetera.' }, { status: 403 });
    if (order.status !== 'open') return Response.json({ error: 'Ese pedido ya está cerrado.' }, { status: 409 });
    if (order.amount < BigInt(rec.amount)) return Response.json({ error: 'El monto bloqueado no alcanza.' }, { status: 409 });
    if (order.basketHash !== rec.basketHash) {
      return Response.json({ error: 'El changuito bloqueado no es el cotizado.' }, { status: 409 });
    }

    rec.openSig = typeof body?.openSig === 'string' ? body.openSig : rec.openSig;
    if (!cotoDemo) rec.mode = mode;
    const items = rec.lines.map((l) => ({ name: l.name, quantity: l.quantity, sku: l.skuId }));
    try {
      if (cotoDemo) {
        // mock-k places and settles. mock-f is checkout.mock_fail (sandbox_mock_fail
        // only while that field is missing) and refunds. Never mock-h.
        rec.jobId = await startJob(orderId, items, undefined, undefined, { mock: true, mockFail: flags.mockFail });
      } else if (mode === 'demo') {
        rec.jobId = await startJob(orderId, items, undefined, undefined, flags, process.env, { demo: true });
        console.log('[checkout/start] demo run');
      } else {
        rec.jobId = await startJob(orderId, items, shopper, undefined, flags);
      }
    } catch (err) {
      // No job means nothing will settle it: the status poll refunds.
      // The error is ours (status, network); the request body is never in it.
      console.error('[checkout/start]', err instanceof Error ? err.message : 'startJob failed');
      rec.error = 'No pudimos arrancar la compra.';
      rec.jobId = 'none';
    }
    rec.phase = 'queued';
    rec.startedAt = Date.now();
    await store.set(rec);
  }

  const res: StatusResponse = {
    orderId,
    stage: 'shopping',
    phase: rec.phase ?? null,
    payment: rec.payment ?? null,
    storeOrderId: rec.storeOrderId ?? null,
    openSig: rec.openSig ?? null,
    closeSig: null,
    handoffUrl: null,
    amountDisplay: (rec.amountCents / 100).toFixed(2),
    error: rec.error ?? null,
    mode: rec.mode ?? null,
    alert: null,
  };
  return Response.json(res);
}
