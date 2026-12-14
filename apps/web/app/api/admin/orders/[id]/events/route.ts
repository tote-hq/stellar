import { isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { listOrderEvents, replayUrlFor } from '../../../../../../lib/obs/order-events.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };

/** The order timeline (#278), one query per order. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  const { id } = await ctx.params;
  if (!/^[0-9a-f]{64}$/.test(id)) return Response.json({ error: 'bad order id' }, { status: 400, headers: PRIVATE });
  const events = await listOrderEvents(id);
  return Response.json({ events, replayUrl: replayUrlFor(events) }, { headers: PRIVATE });
}
