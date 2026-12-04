import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { checkoutStore } from '../../../../../../lib/checkout/store.ts';
import { readJob, relayOperatorCode } from '../../../../../../lib/checkout/sandbox.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };
const CODE = /^\d{4,8}$/;

function reject(error: string, status = 400): Response {
  return Response.json({ error }, { status, headers: PRIVATE });
}

/**
 * The operator's one-time code for the store field. The worker types it.
 * The response is accepted, expired, or rejected, and never the code.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();

  const { id } = await ctx.params;
  let challengeId = '';
  let code = '';
  try {
    const body = (await req.json()) as { challengeId?: unknown; code?: unknown };
    challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
    code = typeof body.code === 'string' ? body.code.trim() : '';
  } catch {
    return reject('El código no es válido.');
  }
  // A code that is not 4–8 digits never leaves this process.
  if (!CODE.test(code) || !challengeId) return reject('El código no es válido.');

  const rec = await checkoutStore().get(id);
  if (!rec?.jobId || rec.jobId === 'none') return reject('No hay un código pendiente.');

  let job;
  try {
    job = await readJob(rec.jobId);
  } catch (err) {
    console.error('[admin/challenge]', err instanceof Error ? err.name : 'read');
    return reject('No pudimos leer el pedido.', 503);
  }
  const challenge = job.challenge;
  const open =
    job.status === 'running' &&
    job.phase === 'needs_human' &&
    challenge?.audience === 'operator' &&
    challenge.kind === 'otp';
  if (!open) return reject('No hay un código pendiente.');

  let result;
  try {
    result = await relayOperatorCode(rec.jobId, challengeId, code);
  } catch (err) {
    console.error('[admin/challenge]', err instanceof Error ? err.name : 'relay');
    return reject('No pudimos enviar el código.', 503);
  }
  return Response.json({ result }, { headers: PRIVATE });
}
