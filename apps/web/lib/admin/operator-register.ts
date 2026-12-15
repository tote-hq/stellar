/**
 * Give a newly reported operator account its row when the console loads.
 *
 * The console lists `operator_account` rows, and a checkout used to be the
 * only thing that inserted one. A new account needs its Coto login before its
 * first order, so the console read adds the missing row too. It asks the
 * instances at most once per 30s, and a failure never reaches the desk.
 *
 * The last-run time sits on `globalThis` so two route bundles share one clock.
 */
import { registerReported } from '../checkout/operator-pool.ts';
import { instanceUrls } from '../checkout/sandbox-instances.ts';
import { fetchOperatorAccountIds } from '../checkout/sandbox.ts';

/** One read of the instances inside this window. */
export const REGISTER_EVERY_MS = 30_000;

const g = globalThis as { __chgRegisterAt?: number };

/** Tests only. Clears the clock. */
export function __resetRegisterForTests(): void {
  delete g.__chgRegisterAt;
}

/** Insert the accounts the instances report and the table lacks. */
export async function registerForDesk(now = Date.now()): Promise<void> {
  if (instanceUrls().length === 0) return;
  if (g.__chgRegisterAt != null && now - g.__chgRegisterAt < REGISTER_EVERY_MS) return;
  g.__chgRegisterAt = now;
  try {
    await registerReported(await fetchOperatorAccountIds());
  } catch (err) {
    console.error('[admin/register]', err instanceof Error ? err.name : 'Error');
  }
}
