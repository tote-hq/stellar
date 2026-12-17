import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { cleanOrderNumber } from '../../../../../../lib/admin/manual-finish.ts';
import { finishJob } from '../../../../../../lib/checkout/sandbox.ts';
import { checkoutStore } from '../../../../../../lib/checkout/store.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };

function answer(result: 'accepted' | 'rejected', status = 200): Response {
  return Response.json({ result }, { status, headers: PRIVATE });
}

/**
 * An operator bought this basket by hand and typed the store's order number.
 * The worker checks it in Coto before the job ends, so nothing here settles.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();

  let number: string | null = null;
  try {
    number = cleanOrderNumber(((await req.json()) as { orderNumber?: unknown } | null)?.orderNumber);
  } catch {
    number = null;
  }
  if (!number) return answer('rejected', 400);

  const { id } = await ctx.params;
  const rec = await checkoutStore().get(id);
  if (!rec?.jobId || rec.jobId === 'none') return answer('rejected');
  try {
    return answer(await finishJob(rec.jobId, number, process.env, admin.hash.slice(0, 12)));
  } catch (err) {
    console.error('[admin/finish]', err instanceof Error ? err.name : 'finish');
    return answer('rejected', 503);
  }
}
