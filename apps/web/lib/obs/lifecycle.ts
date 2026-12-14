/**
 * Web lifecycle events on the order timeline (#278). Each helper only
 * observes: it records, never decides, and never throws.
 */
import { checkoutStore, type CheckoutRecord } from '../checkout/store.ts';
import { isOrderId, isReplayId } from './log.ts';
import { recordOrderEvent } from './order-events.ts';

const MAX_LINES = 25;

function ticketCentavos(rec: CheckoutRecord): number {
  let total = 0;
  for (const line of rec.lines ?? []) {
    const value = Number(line.lineTotal);
    if (Number.isFinite(value)) total += value;
  }
  return Math.round(total);
}

/** After a successful quote: quote, basket_locked, one basket_line per line, and the replay link. */
export async function noteQuote(req: Request, res: Response): Promise<void> {
  try {
    if (!res.ok) return;
    const body = (await res.clone().json().catch(() => null)) as { orderId?: unknown } | null;
    const orderId = body?.orderId;
    if (!isOrderId(orderId)) return;
    const rec = await checkoutStore().get(orderId);
    if (!rec) return;
    const centavos = ticketCentavos(rec);
    await recordOrderEvent(orderId, 'quote', {
      chain: rec.retailer,
      centavos,
      outcome: rec.fulfillmentMode?.mode ?? rec.checkoutKind ?? null,
    });
    const lines = rec.lines ?? [];
    await recordOrderEvent(orderId, 'basket_locked', { count: lines.length, centavos });
    for (const line of lines.slice(0, MAX_LINES)) {
      await recordOrderEvent(orderId, 'basket_line', { line: line.name, sku: line.skuId, quantity: line.quantity });
    }
    await noteReplay(req, orderId);
  } catch {
    // Observing a quote never changes it.
  }
}

/** A valid x-chg-replay header links the PostHog replay, once per order. */
export async function noteReplay(req: Request, orderId: string): Promise<void> {
  const replayId = req.headers.get('x-chg-replay');
  if (!isReplayId(replayId) || !isOrderId(orderId)) return;
  const g = globalThis as typeof globalThis & { __replayLinked?: Set<string> };
  if (!g.__replayLinked) g.__replayLinked = new Set();
  if (g.__replayLinked.has(orderId)) return;
  g.__replayLinked.add(orderId);
  await recordOrderEvent(orderId, 'replay_linked', { replayId });
}

/** Terminal job, once per order. */
export async function noteJobEnd(
  rec: CheckoutRecord,
  job: { phase?: unknown; result?: { payment?: unknown; code?: unknown } | null },
): Promise<void> {
  if (rec.obsJobEnd) return;
  rec.obsJobEnd = true;
  await recordOrderEvent(rec.orderId, 'job_end', {
    phase: typeof job.phase === 'string' ? job.phase : null,
    outcome: typeof job.result?.payment === 'string' ? job.result.payment : null,
    reason: typeof job.result?.code === 'string' ? job.result.code : null,
  });
}

/** The escrow closed, once per order. */
export async function noteClosed(rec: CheckoutRecord): Promise<void> {
  if (rec.obsClosed || !rec.outcome) return;
  rec.obsClosed = true;
  await recordOrderEvent(rec.orderId, 'closed', { outcome: rec.outcome });
}
