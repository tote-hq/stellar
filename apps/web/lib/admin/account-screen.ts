/**
 * Copy for one account card on the operator console.
 * The copy functions are pure. The viewer ticket is a server action:
 * the session route does not return a URL.
 */

export type AccountScreenStatus = 'free' | 'busy' | 'paused' | 'off';
export type CotoSession = 'in' | 'out' | 'unknown';

export interface AccountScreenButton {
  label: 'Ver pantalla' | 'Cerrar pantalla';
  disabled: boolean;
}

export interface AccountSessionSnap {
  open: boolean;
  session: CotoSession;
  since: number | null;
}

const BUSY = 'La cuenta está ocupada.';

/**
 * A free account opens the screen. A paused account can too, unless the
 * screen is already open, in which case the same control closes it.
 * Busy means a job holds the profile, so the control stays off.
 * Off is not a profile the operator can open.
 */
export function accountScreenButton(status: AccountScreenStatus, open: boolean): AccountScreenButton {
  if (open) return { label: 'Cerrar pantalla', disabled: false };
  if (status === 'busy' || status === 'off') return { label: 'Ver pantalla', disabled: true };
  return { label: 'Ver pantalla', disabled: false };
}

/** Badge from `api_session`: in, out, or unknown. */
export function accountSessionBadge(session: CotoSession): string {
  if (session === 'in') return 'Sesión de Coto: iniciada';
  if (session === 'out') return 'Sesión de Coto: no iniciada';
  return 'Sesión de Coto: desconocida';
}

/** 409 is the profile lock, held by a job or by a screen already open. */
export function accountScreenRefusal(status: number): string | null {
  if (status === 409) return BUSY;
  return null;
}

export type AccountViewerBody =
  | { url: string; ticket: string; jobId: string }
  | { url: null; reason: 'closed' | 'unreachable' };

const ACCOUNT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Ticket for the account screen. The session route never carries a URL.
 * The sandbox viewer key is `acct-<id>`, the same ticket route a job uses.
 * The browser only receives this from an admin session, and nothing here is logged.
 */
export async function loadAccountViewer(accountId: string, csrf: string): Promise<AccountViewerBody> {
  'use server';
  const id = accountId.trim().toLowerCase();
  if (!ACCOUNT_ID.test(id)) return { url: null, reason: 'unreachable' };
  const { cookies } = await import('next/headers');
  const { csrfOk, isAdmin, requireAdmin } = await import('./guard.ts');
  const { COTO_VIEWER_FETCH_MS, readCotoViewerOutcome } = await import('../checkout/sandbox.ts');
  const jar = await cookies();
  const cookie = jar.getAll().map((item) => `${item.name}=${item.value}`).join('; ');
  const req = new Request('https://admin.changuito.me/api/admin/accounts/viewer', {
    headers: { cookie, 'x-csrf-token': csrf },
  });
  const admin = await requireAdmin(req);
  if (!isAdmin(admin) || !csrfOk(req, admin.payload)) return { url: null, reason: 'unreachable' };
  const stamp = /^[0-9a-f]{12}$/.test(admin.hash.slice(0, 12)) ? admin.hash.slice(0, 12) : '';
  const outcome = await readCotoViewerOutcome(`acct-${id}`, process.env, COTO_VIEWER_FETCH_MS, stamp);
  if (!outcome.viewer) return { url: null, reason: outcome.reason };
  return outcome.viewer;
}

/**
 * The three fields the card may show. A cookie, a ticket, or a URL on the
 * body is dropped, and a session value outside in/out becomes unknown.
 */
export function accountSessionSnap(body: unknown): AccountSessionSnap | null {
  if (!body || typeof body !== 'object') return null;
  const row = body as Record<string, unknown>;
  if (typeof row.open !== 'boolean') return null;
  const session: CotoSession = row.session === 'in' || row.session === 'out' ? row.session : 'unknown';
  const since = typeof row.since === 'number' && Number.isFinite(row.since) ? row.since : null;
  return { open: row.open, session, since };
}
