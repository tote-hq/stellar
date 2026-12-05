/**
 * Which checkout run a basket gets.
 *
 * `mock` is the operator's in-process sandbox. `live` is an admitted manual
 * checkout: the shopper pays Día with their own card in the viewer. Everything
 * else is `demo`, which stops at the payment step and refunds.
 *
 * The chain's fulfillment mode is decided by `fulfillmentFor` from the
 * `checkout` row (`lib/config.ts`). `checkoutMode` stays the thin map onto
 * the three runs the rest of the app already stores.
 */
import type { CheckoutConfig } from '../config.ts';
import { chainHasRunnableAccount, poolEngaged } from './operator-pool.ts';

export type CheckoutMode = 'live' | 'demo' | 'mock';

export type FulfillmentMode = 'off' | 'mock' | 'dry_run' | 'self' | 'operator';

export type FulfillmentReason =
  | 'manual_unavailable'
  | 'no_operator_account'
  | 'not_configured'
  | 'not_implemented'
  | 'bad_config';

export interface FulfillmentDecision {
  mode: FulfillmentMode;
  reason?: FulfillmentReason;
}

export interface FulfillmentContext {
  row: CheckoutConfig;
  /** True when the manual-checkout worker can open a viewer. */
  manualAvailable: boolean;
  /**
   * True when a reported account is free or busy. Busy still counts: the
   * order queues. Tests set the hook so a quote can see "no account"
   * without seeding the pool. Before any account is registered the default
   * stays true, which is what the fulfillment tests were written against.
   */
  operatorAvailable: (chain: 'dia' | 'coto') => boolean;
}

let operatorAvailableOverride: ((chain: 'dia' | 'coto') => boolean) | null = null;

/** Tests only. `null` restores the pool. An empty pool that was never seeded stays available. */
export function __setOperatorAvailableForTests(
  next: ((chain: 'dia' | 'coto') => boolean) | null,
): void {
  operatorAvailableOverride = next;
}

/**
 * At least one reported account that is not paused or off.
 * A pool that has not been seeded (no database, no test rows) stays available
 * so a quote written before the pool still resolves. Once rows exist, a busy
 * account still counts: the order queues instead of being refused.
 */
export function operatorAvailable(chain: 'dia' | 'coto'): boolean {
  if (operatorAvailableOverride) return operatorAvailableOverride(chain);
  if (!poolEngaged()) return true;
  return chainHasRunnableAccount(chain);
}

export function checkoutMode(input: { mock: boolean; manual: boolean }): CheckoutMode {
  if (input.mock) return 'mock';
  if (input.manual) return 'live';
  return 'demo';
}

/**
 * Día `dry_run` is today's `demo`, Día `self` is `live`, and `mock` is `mock`.
 * Coto `operator` is the `coto_real_v1` kind, not a `CheckoutMode`.
 */
export function fulfillmentCheckoutMode(
  chain: 'dia' | 'coto',
  mode: FulfillmentMode,
): CheckoutMode | 'coto_real_v1' | null {
  if (mode === 'mock') return 'mock';
  if (chain === 'dia' && mode === 'self') return 'live';
  if (chain === 'dia' && mode === 'dry_run') return 'demo';
  if (chain === 'coto' && mode === 'operator') return 'coto_real_v1';
  return null;
}

/**
 * A locked order keeps the mode it was quoted with. It refunds when that mode
 * can no longer run: the chain is `off`, or a `self` / `operator` resource is
 * gone. `mock` and `dry_run` keep running while the chain is not `off`, so a
 * later config change does not downgrade a locked mock into a dry run.
 */
export function storedFulfillmentRunnable(
  stored: FulfillmentMode,
  current: FulfillmentDecision,
): boolean {
  if (current.mode === 'off') return false;
  if (stored === 'self' || stored === 'operator') return current.mode === stored;
  return stored === 'mock' || stored === 'dry_run';
}

export function fulfillmentFor(chain: 'dia' | 'coto', ctx: FulfillmentContext): FulfillmentDecision {
  const parsed = chain === 'dia' ? ctx.row.dia : ctx.row.coto;
  if (parsed.reason === 'bad_config') return { mode: 'off', reason: 'bad_config' };
  if (parsed.reason === 'not_configured') return { mode: 'off', reason: 'not_configured' };
  if (parsed.mode === 'off') return { mode: 'off' };
  // Día operator is not built yet. The reason is `not_implemented`, not a
  // missing account, so a later issue can remove this rule alone.
  if (chain === 'dia' && parsed.mode === 'operator') return { mode: 'off', reason: 'not_implemented' };
  if (parsed.mode === 'self') {
    if (!ctx.manualAvailable) return { mode: 'off', reason: 'manual_unavailable' };
    return { mode: 'self' };
  }
  if (parsed.mode === 'operator') {
    if (!ctx.operatorAvailable(chain)) return { mode: 'off', reason: 'no_operator_account' };
    return { mode: 'operator' };
  }
  if (parsed.mode === 'mock') return { mode: 'mock' };
  if (parsed.mode === 'dry_run') return { mode: 'dry_run' };
  return { mode: 'off', reason: 'bad_config' };
}
