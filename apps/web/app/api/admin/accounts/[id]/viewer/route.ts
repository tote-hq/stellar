import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { adminViewerBody } from '../../../../../../lib/admin/viewer-connect.ts';
import { COTO_VIEWER_FETCH_MS, readCotoViewerOutcome } from '../../../../../../lib/checkout/sandbox.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };
const ACCOUNT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Ticket for one account's screen. The sandbox key is `acct-<id>`, the same
 * viewer a job uses. The session route never carries this URL. Admin session
 * and CSRF are both required. Nothing here is stored or logged.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();
  const id = (await ctx.params).id.trim().toLowerCase();
  if (!ACCOUNT_ID.test(id)) return Response.json(adminViewerBody(null, 'unreachable'), { headers: PRIVATE });
  const stamp = /^[0-9a-f]{12}$/.test(admin.hash.slice(0, 12)) ? admin.hash.slice(0, 12) : '';
  const outcome = await readCotoViewerOutcome(`acct-${id}`, process.env, COTO_VIEWER_FETCH_MS, stamp);
  if (!outcome.viewer) return Response.json(adminViewerBody(null, outcome.reason), { headers: PRIVATE });
  return Response.json(adminViewerBody(outcome.viewer), { headers: PRIVATE });
}
