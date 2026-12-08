import { csrfOk, empty401, isAdmin, requireAdmin } from '../../../../../../lib/admin/guard.ts';
import { db, hasDatabase } from '../../../../../../lib/db.ts';
import {
  pause,
  readAccount,
  type AccountStatus,
  type PoolAccount,
} from '../../../../../../lib/checkout/operator-pool.ts';
import {
  closeAccountSession,
  openAccountSession,
  readAccountSession,
  type AccountSessionResult,
  type AccountSessionView,
} from '../../../../../../lib/checkout/sandbox.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRIVATE = { 'cache-control': 'private, no-store' };
const ACCOUNT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
 * `pause` is the only pool write that does not require a busy order, and it
 * always sets `paused`. The previous status and pause reason ride in
 * `pausedReason` so DELETE can put them back. The prefix keeps a real pause
 * reason (for example `unknown_outcome`) from being shown as this screen.
 */
const SCREEN = 'account_screen:';
const BUSY_MESSAGE = 'La cuenta está ocupada.';

const STATUSES = new Set<AccountStatus>(['free', 'busy', 'paused', 'off']);

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: PRIVATE });
}

function accountId(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  return ACCOUNT_ID.test(text) ? text : null;
}

function screenReason(status: AccountStatus, pausedReason: string | null): string {
  return SCREEN + JSON.stringify({ s: status, r: pausedReason });
}

function previousScreen(reason: string | null): { status: AccountStatus; pausedReason: string | null } | null {
  if (!reason?.startsWith(SCREEN)) return null;
  try {
    const parsed = JSON.parse(reason.slice(SCREEN.length)) as { s?: unknown; r?: unknown };
    if (typeof parsed.s !== 'string' || !STATUSES.has(parsed.s as AccountStatus)) return null;
    if (parsed.r != null && typeof parsed.r !== 'string') return null;
    return { status: parsed.s as AccountStatus, pausedReason: parsed.r ?? null };
  } catch {
    return null;
  }
}

/**
 * `saveRow` is private to the pool. DELETE has to write the previous status
 * into Postgres and into the same isolate cache `pause` just updated, or the
 * account stays unassignable in one of the two places.
 */
async function persistRow(row: PoolAccount): Promise<void> {
  if (hasDatabase()) {
    const sql = db();
    const lockedAt = row.lockedAt == null ? null : new Date(row.lockedAt);
    await sql`
      update operator_account
         set status = ${row.status},
             current_order = ${row.currentOrder},
             paused_reason = ${row.pausedReason},
             locked_at = ${lockedAt},
             spent_on = ${row.spentOn},
             spent_centavos = ${row.spentCentavos},
             updated_at = now()
       where id = ${row.id}`;
  }
  const pool = (globalThis as { __chgOperatorPool?: { accounts: Map<string, PoolAccount> } }).__chgOperatorPool;
  pool?.accounts.set(row.id, { ...row });
}

async function pauseForScreen(id: string): Promise<void> {
  const row = await readAccount(id);
  if (!row) return;
  if (row.pausedReason?.startsWith(SCREEN)) return;
  await pause(id, screenReason(row.status, row.pausedReason));
}

async function restoreFromScreen(id: string): Promise<void> {
  const row = await readAccount(id);
  if (!row || row.status !== 'paused') return;
  const previous = previousScreen(row.pausedReason);
  if (!previous) return;
  await persistRow({ ...row, status: previous.status, pausedReason: previous.pausedReason });
}

function fromSandbox(result: AccountSessionResult): Response | AccountSessionView {
  if (!result.ok) {
    if (result.status === 409) return json({ message: BUSY_MESSAGE }, 409);
    return json({ message: 'No se pudo usar la pantalla.' }, 503);
  }
  return result.view;
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  const id = accountId((await ctx.params).id);
  if (!id) return json({ message: 'La cuenta no es válida.' }, 422);
  try {
    const answered = fromSandbox(await readAccountSession(id));
    if (answered instanceof Response) return answered;
    // The sandbox idle timer closes the screen without DELETE. The next
    // console poll is this GET, so a closed screen frees the account here.
    if (!answered.open) await restoreFromScreen(id);
    return json(answered);
  } catch (err) {
    console.error('[admin/account-session]', err instanceof Error ? err.name : 'read');
    return json({ message: 'No se pudo usar la pantalla.' }, 503);
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();
  const id = accountId((await ctx.params).id);
  if (!id) return json({ message: 'La cuenta no es válida.' }, 422);
  try {
    const answered = fromSandbox(await openAccountSession(id));
    if (answered instanceof Response) return answered;
    await pauseForScreen(id);
    return json(answered);
  } catch (err) {
    console.error('[admin/account-session]', err instanceof Error ? err.name : 'open');
    return json({ message: 'No se pudo usar la pantalla.' }, 503);
  }
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  if (!csrfOk(req, admin.payload)) return empty401();
  const id = accountId((await ctx.params).id);
  if (!id) return json({ message: 'La cuenta no es válida.' }, 422);
  try {
    const answered = fromSandbox(await closeAccountSession(id));
    if (answered instanceof Response) return answered;
    await restoreFromScreen(id);
    return json(answered);
  } catch (err) {
    console.error('[admin/account-session]', err instanceof Error ? err.name : 'close');
    return json({ message: 'No se pudo usar la pantalla.' }, 503);
  }
}
