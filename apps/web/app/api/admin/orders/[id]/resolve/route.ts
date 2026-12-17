import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { cleanOrderNumber } from '../../../../../../lib/admin/manual-finish.ts';
import { resolveState, resolveUnknown, type ResolveDecision } from '../../../../../../lib/checkout/resolve-unknown.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ORDER_ID = /^[0-9a-f]{64}$/;

function answer(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
}

function decisionOf(body: unknown): ResolveDecision | null {
  if (!body || typeof body !== 'object') return null;
  const { outcome, orderNumber } = body as { outcome?: unknown; orderNumber?: unknown };
  if (outcome === 'not_placed' || outcome === 'closed') return { outcome };
  const number = outcome === 'placed' ? cleanOrderNumber(orderNumber) : null;
  return number ? { outcome: 'placed', orderNumber: number } : null;
}

/** Whether this order is held as unknown, and how its escrow stands. `escrow: null` offers nothing. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  const { id } = await ctx.params;
  if (!ORDER_ID.test(id)) return answer({ escrow: null }, 400);
  try {
    return answer({ escrow: await resolveState(id) });
  } catch (err) {
    console.error('[admin/resolve]', err instanceof Error ? err.name : 'read');
    return answer({ escrow: null }, 503);
  }
}

/** Close an order held as unknown, as the operator found it in the store. This moves money. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();
  const { id } = await ctx.params;
  const decision = decisionOf(await req.json().catch(() => null));
  if (!ORDER_ID.test(id) || !decision) return answer({ result: 'rejected' }, 400);
  try {
    return answer({ result: await resolveUnknown(id, decision, admin.hash.slice(0, 12)) });
  } catch (err) {
    console.error('[admin/resolve]', err instanceof Error ? err.name : 'resolve');
    return answer({ result: 'failed' }, 503);
  }
}
