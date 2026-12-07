import { isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { adminViewerBody } from '../../../../../../lib/admin/viewer-connect.ts';
import { readCotoViewerOutcome } from '../../../../../../lib/checkout/sandbox.ts';
import { checkoutStore } from '../../../../../../lib/checkout/store.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };

/** The URL and the ticket are fetched live and not written to the notification or the order. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  const { id } = await ctx.params;
  const rec = await checkoutStore().get(id);
  if (!rec?.jobId || rec.jobId === 'none') {
    const code = rec?.resultCode;
    const message = rec?.resultMessage;
    const detail = code || message ? { code, message } : undefined;
    return Response.json(adminViewerBody(null, 'closed', detail), { headers: PRIVATE });
  }
  const outcome = await readCotoViewerOutcome(rec.jobId);
  if (!outcome.viewer) return Response.json(adminViewerBody(null, outcome.reason), { headers: PRIVATE });
  return Response.json(adminViewerBody(outcome.viewer), { headers: PRIVATE });
}
