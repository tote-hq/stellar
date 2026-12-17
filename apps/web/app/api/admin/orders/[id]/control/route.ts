import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { readJob, setControl } from '../../../../../../lib/checkout/sandbox.ts';
import { checkoutStore } from '../../../../../../lib/checkout/store.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };

function rejected(status = 200): Response {
  return Response.json({ result: 'rejected' }, { status, headers: PRIVATE });
}

function controlOf(value: unknown): 'agent' | 'human' | null {
  return value === 'agent' || value === 'human' ? value : null;
}

/** True for this admin, false for another one, null when nobody took control. */
function mineOf(holder: unknown, hash: string): boolean | null {
  return typeof holder === 'string' && holder ? holder === hash.slice(0, 12) : null;
}

/**
 * Who has the Coto operator browser, and the switch between the agent and a person.
 * The body is that state only, and never the job, the ticket, or a URL.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;

  const { id } = await ctx.params;
  const rec = await checkoutStore().get(id);
  if (!rec?.jobId || rec.jobId === 'none') {
    return Response.json({ control: null, phase: null, since: null }, { headers: PRIVATE });
  }

  try {
    const job = await readJob(rec.jobId);
    return Response.json(
      {
        control: controlOf(job.control),
        phase: job.phase ?? null,
        since: typeof job.since === 'number' ? job.since : null,
        mine: mineOf(job.holder, admin.hash),
        step: typeof job.step === 'string' ? job.step : null,
        finish: typeof job.finish === 'string' ? job.finish : null,
        limitCentavos: typeof job.limit_centavos === 'number' ? job.limit_centavos : null,
      },
      { headers: PRIVATE },
    );
  } catch (err) {
    console.error('[admin/control]', err instanceof Error ? err.name : 'read');
    return rejected(503);
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();

  let to: unknown;
  try {
    const body = (await req.json()) as { to?: unknown };
    to = body && typeof body === 'object' ? body.to : undefined;
  } catch {
    to = undefined;
  }
  if (to !== 'human' && to !== 'agent') return rejected(400);

  const { id } = await ctx.params;
  const rec = await checkoutStore().get(id);
  if (!rec?.jobId || rec.jobId === 'none') return rejected();

  try {
    const stamp = /^[0-9a-f]{12}$/.test(admin.hash.slice(0, 12)) ? admin.hash.slice(0, 12) : '';
    const { holder, ...result } = await setControl(rec.jobId, to, process.env, stamp);
    return Response.json({ ...result, mine: mineOf(holder, admin.hash) }, { headers: PRIVATE });
  } catch (err) {
    console.error('[admin/control]', err instanceof Error ? err.name : 'control');
    return rejected(503);
  }
}
