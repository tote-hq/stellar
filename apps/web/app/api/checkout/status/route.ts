/**
 * GET /api/checkout/status?orderId=…  ->  StatusResponse
 *
 * The checkout dialog polls this every few seconds. Each poll asks the
 * sandbox how far it got and, when the job is over (or the escrow deadline
 * has passed), closes the escrow. That work is `advanceOrder` in
 * lib/checkout/advance-order.ts. This route only checks the session and that
 * the caller is the buyer.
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
import { adminStore } from '../../../../lib/admin/store.ts';
import { advanceOrder } from '../../../../lib/checkout/advance-order.ts';
import { cotoDemoPayRecord, settleBasis } from '../../../../lib/checkout/coto-guard.ts';
import { shopperPrompt, type ShopperPrompt } from '../../../../lib/checkout/coto-real.ts';
import { resolverFailureCode, resolverLogLine } from '../../../../lib/checkout/resolver-alert.ts';
import { checkoutStore, type CheckoutRecord } from '../../../../lib/checkout/store.ts';
import { readSessionUser, sessionMismatchResponse } from '../../../../lib/session-match.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A Coto mock must not inherit the Día order form. Día keeps it. */
export function rememberStoreOrderForm(rec: CheckoutRecord, orderFormId: string | undefined): void {
  if (!cotoDemoPayRecord(rec)) rec.storeOrderForm = orderFormId;
}

/** Receipt basis for this record. The chain still checks the basket hash. */
export function receiptBasis(rec: CheckoutRecord): string {
  return settleBasis(rec);
}

/**
 * The job's question, filtered, then stored. `openPrompt` runs only after
 * `shopperPrompt` accepts the question.
 */
export async function askShopperFromJob(
  rec: CheckoutRecord,
  prompt: { label: string; fieldRef?: string | null; options?: ShopperPrompt['options'] },
): Promise<ShopperPrompt | null> {
  const asked = shopperPrompt({
    label: prompt.label,
    fieldRef: prompt.fieldRef ?? null,
    options: prompt.options ?? null,
  });
  if (!asked) return null;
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
  return asked;
}

/** A pending question, including one an operator asked in another phase. */
export async function askShopperFromPending(rec: CheckoutRecord): Promise<ShopperPrompt | null> {
  try {
    const pending = await adminStore().pendingPrompt(rec.orderId);
    if (!pending) return null;
    return shopperPrompt({
      label: pending.label,
      fieldRef: pending.fieldRef,
      options: pending.options,
    });
  } catch (err) {
    console.error('[checkout/status] prompt', err instanceof Error ? err.name : 'query');
    return null;
  }
}

/** Close failures log a code, never the raw error. */
export function logResolverCloseFailed(orderId: string, err: unknown, failures: number): void {
  console.error('[checkout/status]', JSON.stringify(resolverLogLine('resolver_close_failed', orderId, resolverFailureCode(err), failures)));
}

export async function GET(req: Request): Promise<Response> {
  const user = await readSessionUser(req);
  if (!user.ok && user.mismatch) return sessionMismatchResponse(req);
  if (!user.ok) return Response.json({ error: 'Iniciá sesión.' }, { status: 401 });

  const orderId = new URL(req.url).searchParams.get('orderId') ?? '';
  if (!/^[0-9a-f]{64}$/.test(orderId)) return Response.json({ error: 'Pedido inválido.' }, { status: 400 });

  const rec = await checkoutStore().get(orderId);
  if (!rec || rec.buyer !== user.address) return Response.json({ error: 'No encontramos ese pedido.' }, { status: 404 });
  return advanceOrder(rec);
}
