/**
 * Move busy operator accounts forward when the console loads.
 *
 * The shopper poll is not the only thing that may free an account. Each
 * console read calls `advanceOrder` for a busy row's current order, at most
 * once per order per 30s, then `sweepStale`. A thrown advance is logged by
 * error name and does not stop the rest of the desk.
 *
 * The last-run map sits on `globalThis` so two route bundles share one clock.
 */
import { advanceOrder } from '../checkout/advance-order.ts';
import { listOperatorAccounts, sweepStale } from '../checkout/operator-pool.ts';
import { checkoutStore, type CheckoutRecord } from '../checkout/store.ts';

/** The console waits this long, then builds the desk anyway. */
export const RECONCILE_CAP_MS = 5_000;

/** One advance per order inside this window. */
export const RECONCILE_EVERY_MS = 30_000;

type AdvanceFn = (rec: CheckoutRecord) => Promise<Response>;

const g = globalThis as { __chgReconcileAt?: Map<string, number> };

let advanceOverride: AdvanceFn | null = null;

function lastRun(): Map<string, number> {
  return (g.__chgReconcileAt ??= new Map());
}

function logName(err: unknown): void {
  console.error('[admin/reconcile]', err instanceof Error ? err.name : 'Error');
}

/** Tests only. `null` restores `advanceOrder`. */
export function __setReconcileAdvanceForTests(next: AdvanceFn | null): void {
  advanceOverride = next;
}

/** Tests only. Clears the per-order clock. */
export function __resetReconcileForTests(): void {
  lastRun().clear();
  advanceOverride = null;
}

async function advance(rec: CheckoutRecord): Promise<Response> {
  if (advanceOverride) return advanceOverride(rec);
  return advanceOrder(rec);
}

/** Advance each busy order once per 30s, then free locks that are past the stale window. */
export async function reconcileBusy(now = Date.now()): Promise<void> {
  let accounts;
  try {
    accounts = await listOperatorAccounts();
  } catch (err) {
    logName(err);
    return;
  }

  for (const account of accounts) {
    if (account.status !== 'busy' || !account.currentOrder) continue;
    const orderId = account.currentOrder;
    const seen = lastRun().get(orderId);
    if (seen != null && now - seen < RECONCILE_EVERY_MS) continue;

    let rec: CheckoutRecord | undefined;
    try {
      rec = await checkoutStore().get(orderId);
    } catch (err) {
      logName(err);
      continue;
    }
    if (!rec) continue;

    lastRun().set(orderId, now);
    try {
      await advance(rec);
    } catch (err) {
      logName(err);
    }
  }

  try {
    await sweepStale(now);
  } catch (err) {
    logName(err);
  }
}
