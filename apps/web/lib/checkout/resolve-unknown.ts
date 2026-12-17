/**
 * An operator closes a Coto order the robot could not classify
 * (tote-hq/changuito-tasks#287). The person checked the store; this moves the
 * escrow the way they say, once, and frees the account.
 *
 * The shopper gets the same record a robot purchase leaves. The order number
 * never goes into an event, a log line or an error.
 */
import { recordOrderEvent } from '../obs/order-events.ts';
import { closeOrder, releaseRecorded } from './advance-order.ts';
import { cotoRealRecord } from './coto-guard.ts';
import { shopperCopy } from './coto-real.ts';
import { readOrder } from './escrow-server.ts';
import { finishFromRecord } from './operator-pool.ts';
import { claimStoreOrder, dropStoreOrder, keepSentStoreOrder, sentStoreOrder, withResolveLease } from './store-order-claim.ts';
import { checkoutStore, type CheckoutRecord } from './store.ts';

/** `closed` moves no money: the escrow already closed and only the record and the account are behind. */
export type ResolveDecision =
  | { outcome: 'placed'; orderNumber: string }
  | { outcome: 'not_placed' }
  | { outcome: 'closed' };

export type ResolveResult = 'settled' | 'refunded' | 'busy' | 'used' | 'failed' | 'rejected';

/** Held: the robot pressed Pay, or a person may have, and nobody could prove the result. */
export function heldUnknown(rec: CheckoutRecord | undefined): rec is CheckoutRecord {
  return Boolean(rec && cotoRealRecord(rec) && rec.payment === 'unknown');
}

/** What the order page may offer. Null when this order is not held. */
export async function resolveState(orderId: string): Promise<'open' | 'settled' | 'refunded' | null> {
  const rec = await checkoutStore().get(orderId);
  if (!heldUnknown(rec)) return null;
  return rec.outcome ?? (await readOrder(orderId))?.status ?? null;
}

/** What the store charged. The approved lock when nobody read it, so the daily cap never counts a purchase as free. */
function chargedFor(rec: CheckoutRecord): number {
  return rec.chargedTotalCentavos ?? rec.lockCentavos ?? 0;
}

export async function resolveUnknown(orderId: string, decision: ResolveDecision, admin: string): Promise<ResolveResult> {
  const result = await withResolveLease(orderId, () => decide(orderId, decision, admin));
  return result ?? 'busy';
}

async function decide(orderId: string, decision: ResolveDecision, admin: string): Promise<ResolveResult> {
  const rec = await checkoutStore().get(orderId);
  if (rec?.operatorResolved && rec.outcome) {
    // A press that died after the close can leave the account behind.
    const finish = finishFromRecord(rec);
    if (finish) await releaseRecorded(rec, finish, 'from_record');
    return rec.outcome;
  }
  if (!heldUnknown(rec)) return 'rejected';

  const order = await readOrder(orderId);
  if (!order) return 'failed';
  if (decision.outcome === 'closed' && order.status === 'open') return 'rejected';

  const number = decision.outcome === 'placed' ? decision.orderNumber : undefined;
  if (number && !(await claimStoreOrder(number, orderId))) return 'used';
  const sent = await sentStoreOrder(orderId);
  if (number && number !== sent) {
    // With the escrow open, the earlier number did not settle: this one corrects it.
    if (sent && order.status === 'open') await dropStoreOrder(sent, orderId);
    await keepSentStoreOrder(orderId, number);
  }

  const bought = number !== undefined || (decision.outcome === 'closed' && order.status === 'settled');
  await recordOrderEvent(orderId, 'operator_resolve', { admin, outcome: bought ? 'placed' : 'not_attempted' });
  await closeOrder(rec, bought ? 'settle' : 'refund', {
    order,
    operatorFinish: { outcome: bought ? 'placed' : 'not_attempted', charged: bought ? chargedFor(rec) : 0 },
    storeOrderId: number,
    // The chain may have closed the other way. The record says what the chain did.
    onClosed(closed) {
      const settled = closed.outcome === 'settled';
      closed.operatorResolved = true;
      closed.payment = settled ? 'placed' : 'not_attempted';
      closed.storeOrderId = settled ? number ?? sent : undefined;
      closed.error = settled ? undefined : shopperCopy(null);
      closed.resultCode = undefined;
    },
  });
  if (!rec.outcome) return 'failed';
  // Refunded as not bought: an earlier number was wrong, so it goes back.
  if (rec.outcome === 'refunded' && decision.outcome === 'not_placed' && sent) await dropStoreOrder(sent, orderId);
  return rec.outcome;
}
