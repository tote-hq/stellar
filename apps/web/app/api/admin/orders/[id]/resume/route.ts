import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { checkoutStore } from '../../../../../../lib/checkout/store.ts';
import { readJob, resumeJob } from '../../../../../../lib/checkout/sandbox.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };
const SCREEN = new Set(['captcha', 'card', 'unknown']);

function answer(result: 'accepted' | 'rejected', status = 200): Response {
  return Response.json({ result }, { status, headers: PRIVATE });
}

/**
 * The operator finished the screen. The worker looks again.
 * The body is accepted or rejected, and never the job, the ticket, or the viewer URL.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();

  const { id } = await ctx.params;
  const rec = await checkoutStore().get(id);
  if (!rec?.jobId || rec.jobId === 'none') return answer('rejected');

  let job;
  try {
    job = await readJob(rec.jobId);
  } catch (err) {
    console.error('[admin/resume]', err instanceof Error ? err.name : 'read');
    return answer('rejected', 503);
  }
  const challenge = job.challenge;
  const open =
    job.status === 'running' &&
    job.phase === 'needs_human' &&
    challenge?.audience === 'operator' &&
    SCREEN.has(challenge.kind);
  if (!open) return answer('rejected');

  let result;
  try {
    const stamp = /^[0-9a-f]{12}$/.test(admin.hash.slice(0, 12)) ? admin.hash.slice(0, 12) : '';
    result = await resumeJob(rec.jobId, process.env, stamp);
  } catch (err) {
    console.error('[admin/resume]', err instanceof Error ? err.name : 'resume');
    return answer('rejected', 503);
  }
  return answer(result);
}
