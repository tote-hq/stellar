/**
 * cart_changed (#278): one JSON line when the drawn basket changes. It names
 * the session, the source and the line that moved, by sku and quantity only.
 * Never a price, a name or a postal code. Never throws.
 */
import { obsLog } from './log.ts';

type Line = { skuId: string; quantity: number };

/** The first line whose quantity differs from before, or that was removed. */
function changedLine(before: readonly Line[], after: readonly Line[]): Line | null {
  const prior = new Map(before.map((line) => [line.skuId, line.quantity]));
  for (const line of after) {
    if (prior.get(line.skuId) !== line.quantity) return line;
  }
  const now = new Set(after.map((line) => line.skuId));
  const gone = before.find((line) => !now.has(line.skuId));
  return gone ? { skuId: gone.skuId, quantity: 0 } : null;
}

export function logCartChanged(
  sessionId: string,
  source: 'hop' | 'click',
  cart: { retailer?: string; lines: readonly Line[] } | null | undefined,
  before: readonly Line[] = [],
  hop?: number,
): void {
  try {
    if (!cart) return;
    const line = changedLine(before, cart.lines);
    obsLog('chat', 'cart_changed', {
      sessionId,
      source,
      chain: cart.retailer,
      count: cart.lines.length,
      ...(line ? { sku: line.skuId, quantity: line.quantity } : {}),
      ...(typeof hop === 'number' ? { hop } : {}),
    });
  } catch {
    // A log line never changes the turn.
  }
}
