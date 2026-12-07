import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../lib/admin/guard.ts';
import { isOperatorWaitMinutes, writeCheckoutField } from '../../../../lib/config.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };
const DIA = ['off', 'mock', 'dry_run', 'self', 'operator'];
const COTO = ['off', 'mock', 'operator'];

/**
 * One chain's mode, or Coto's operator wait. Caps stay on the CLI.
 * A bad CSRF token writes nothing. An out-of-range wait writes nothing.
 */
export async function POST(req: Request): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();

  let chain = '';
  let mode = '';
  let hasMode = false;
  let hasWait = false;
  let wait: unknown;
  try {
    const body = (await req.json()) as { chain?: unknown; mode?: unknown; operatorWaitMinutes?: unknown };
    chain = typeof body.chain === 'string' ? body.chain : '';
    hasMode = Object.prototype.hasOwnProperty.call(body, 'mode');
    hasWait = Object.prototype.hasOwnProperty.call(body, 'operatorWaitMinutes');
    mode = typeof body.mode === 'string' ? body.mode : '';
    wait = body.operatorWaitMinutes;
  } catch {
    return Response.json({ error: 'Ese modo no es válido.' }, { status: 400, headers: PRIVATE });
  }
  if (!hasMode && !hasWait) {
    return Response.json({ error: 'Ese modo no es válido.' }, { status: 400, headers: PRIVATE });
  }

  const allowed = chain === 'dia' ? DIA : chain === 'coto' ? COTO : null;
  if (hasMode && (!allowed || !allowed.includes(mode))) {
    return Response.json({ error: 'Ese modo no es válido.' }, { status: 400, headers: PRIVATE });
  }
  if (hasWait && (chain !== 'coto' || !isOperatorWaitMinutes(wait))) {
    return Response.json({ error: 'Esa espera no es válida.' }, { status: 400, headers: PRIVATE });
  }
  if (!hasMode && chain !== 'coto') {
    return Response.json({ error: 'Esa espera no es válida.' }, { status: 400, headers: PRIVATE });
  }

  try {
    if (hasMode) await writeCheckoutField(`${chain}.mode`, mode);
    if (hasWait) await writeCheckoutField('coto.operator_wait_minutes', wait);
  } catch (err) {
    console.error('[admin/checkout]', err instanceof Error ? err.name : 'write');
    return Response.json({ error: 'No pudimos guardar el modo.' }, { status: 503, headers: PRIVATE });
  }
  return Response.json({ ok: true }, { headers: PRIVATE });
}
