import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../lib/admin/guard.ts';
import { writeCheckoutField } from '../../../../lib/config.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };
const DIA = ['off', 'mock', 'dry_run', 'self', 'operator'];
const COTO = ['off', 'mock', 'operator'];

/**
 * One chain's mode. Caps stay on the CLI. A bad CSRF token writes nothing.
 */
export async function POST(req: Request): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();

  let chain = '';
  let mode = '';
  try {
    const body = (await req.json()) as { chain?: unknown; mode?: unknown };
    chain = typeof body.chain === 'string' ? body.chain : '';
    mode = typeof body.mode === 'string' ? body.mode : '';
  } catch {
    return Response.json({ error: 'Ese modo no es válido.' }, { status: 400, headers: PRIVATE });
  }
  const allowed = chain === 'dia' ? DIA : chain === 'coto' ? COTO : null;
  if (!allowed || !allowed.includes(mode)) {
    return Response.json({ error: 'Ese modo no es válido.' }, { status: 400, headers: PRIVATE });
  }
  try {
    await writeCheckoutField(`${chain}.mode`, mode);
  } catch (err) {
    console.error('[admin/checkout]', err instanceof Error ? err.name : 'write');
    return Response.json({ error: 'No pudimos guardar el modo.' }, { status: 503, headers: PRIVATE });
  }
  return Response.json({ ok: true }, { headers: PRIVATE });
}
