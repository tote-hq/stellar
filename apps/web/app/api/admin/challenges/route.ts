import { isAdmin, requireAdmin } from '../../../../lib/admin/guard.ts';
import {
  accountsPanel,
  capsPanel,
  needsHumanBody,
  publicOperatorChallenge,
  sortChallenges,
  type OperatorChallengeItem,
} from '../../../../lib/admin/operator-console.ts';
import { RECONCILE_CAP_MS, reconcileBusy } from '../../../../lib/admin/operator-reconcile.ts';
import { registerForDesk } from '../../../../lib/admin/operator-register.ts';
import { adminStore } from '../../../../lib/admin/store.ts';
import { checkoutConfig, getConfig } from '../../../../lib/config.ts';
import { fulfillmentFor, operatorAvailable } from '../../../../lib/checkout/mode.ts';
import { manualAvailable } from '../../../../lib/checkout/manual-server.ts';
import { listOperatorAccounts, listOperatorQueue } from '../../../../lib/checkout/operator-pool.ts';
import { readJob } from '../../../../lib/checkout/sandbox.ts';
import { checkoutStore } from '../../../../lib/checkout/store.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };

/**
 * Open operator challenges for every busy account, plus the console panels.
 * The shopper does not have to be polling for a challenge to show up here.
 * The load advances each busy order first, so an order that is already over
 * frees the account. The advance is capped; a slow or failed one still
 * returns the desk.
 */
async function reconcileForDesk(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const work = reconcileBusy().then(
    () => {
      settled = true;
    },
    (err: unknown) => {
      settled = true;
      console.error('[admin/challenges] reconcile', err instanceof Error ? err.name : 'reconcile');
    },
  );
  await new Promise<void>((resolve) => {
    timer = setTimeout(resolve, RECONCILE_CAP_MS);
    void work.then(() => resolve());
  });
  if (timer) clearTimeout(timer);
  if (!settled) console.error('[admin/challenges] reconcile', 'TimeoutError');
}

export async function GET(req: Request): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;

  // An account an instance just started reporting gets its row first, so this
  // load already lists it.
  await Promise.all([reconcileForDesk(), registerForDesk()]);

  const accounts = await listOperatorAccounts();
  const values = await getConfig();
  const row = checkoutConfig(values);
  const manual = await manualAvailable().catch(() => false);
  const challenges: OperatorChallengeItem[] = [];
  const phases = new Map<string, string>();

  for (const account of accounts) {
    if (account.status !== 'busy' || !account.currentOrder) continue;
    const rec = await checkoutStore().get(account.currentOrder);
    if (!rec?.jobId || rec.jobId === 'none') continue;
    let job;
    try {
      job = await readJob(rec.jobId);
    } catch (err) {
      console.error('[admin/challenges]', err instanceof Error ? err.name : 'read');
      continue;
    }
    if (typeof job.phase === 'string' && job.phase.length > 0) phases.set(account.id, job.phase);
    if (job.status !== 'running' || !job.challenge) continue;
    const item = publicOperatorChallenge({
      challenge: job.challenge,
      orderId: rec.orderId,
      accountId: account.id,
      chain: account.chain,
    });
    if (!item) continue;
    challenges.push(item);
    try {
      await adminStore().notifyOnce('needs_human', rec.orderId, needsHumanBody(item.kind));
    } catch (err) {
      console.error('[admin/challenges] notify', err instanceof Error ? err.name : 'insert');
    }
  }

  return Response.json(
    {
      challenges: sortChallenges(challenges),
      accounts: accountsPanel(accounts).map((row) => {
        const phase = phases.get(row.id);
        return phase ? { ...row, phase } : row;
      }),
      caps: capsPanel(accounts, row.caps),
      modes: {
        dia: fulfillmentFor('dia', { row, manualAvailable: manual, operatorAvailable }),
        coto: {
          ...fulfillmentFor('coto', { row, manualAvailable: true, operatorAvailable }),
          operatorWaitMinutes: row.coto.operatorWaitMinutes,
        },
      },
      queue: await listOperatorQueue(),
    },
    { headers: PRIVATE },
  );
}
