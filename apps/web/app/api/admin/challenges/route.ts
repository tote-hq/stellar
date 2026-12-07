import { adminStore } from '../../../../lib/admin/store.ts';
import {
  accountsPanel,
  capsPanel,
  needsHumanBody,
  publicOperatorChallenge,
  sortChallenges,
  type OperatorChallengeItem,
} from '../../../../lib/admin/operator-console.ts';
import { isAdmin, requireAdmin } from '../../../../lib/admin/guard.ts';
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
 */
export async function GET(req: Request): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;

  const accounts = await listOperatorAccounts();
  const values = await getConfig();
  const row = checkoutConfig(values);
  const manual = await manualAvailable().catch(() => false);
  const challenges: OperatorChallengeItem[] = [];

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
      accounts: accountsPanel(accounts),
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
