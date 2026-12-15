/**
 * Copy for one account card on the operator console.
 * Pure, so the client page can import it. The viewer ticket is not here:
 * the console fetches it from the account viewer route.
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
  /** What a browser on this account last showed. Only on a closed screen. */
  last?: LastSession;
}

export interface LastSession {
  session: 'in' | 'out';
  at: number;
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

function ago(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return 'hace menos de 1 min';
  if (minutes < 60) return `hace ${minutes} min`;
  return `hace ${Math.floor(minutes / 60)} h`;
}

/**
 * An open screen shows what it reads now. A closed one shows what a browser
 * last read and how long ago, so a login is not "desconocida" the moment the
 * operator closes it, and an old answer is not taken for a live one.
 */
export function accountSessionLine(snap: AccountSessionSnap | undefined, now: number): string {
  if (!snap) return accountSessionBadge('unknown');
  if (snap.open || !snap.last) return accountSessionBadge(snap.session);
  return `${accountSessionBadge(snap.last.session)} (${ago(snap.last.at, now)})`;
}

/** 409 is the profile lock, held by a job or by a screen already open. */
export function accountScreenRefusal(status: number): string | null {
  if (status === 409) return BUSY;
  return null;
}

/** Only `in` or `out` with a finite time. Anything else on it is dropped. */
export function lastSession(value: unknown): LastSession | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.session !== 'in' && row.session !== 'out') return null;
  if (typeof row.at !== 'number' || !Number.isFinite(row.at)) return null;
  return { session: row.session, at: row.at };
}

/**
 * The fields the card may show. A cookie, a ticket, or a URL on the
 * body is dropped, and a session value outside in/out becomes unknown.
 */
export function accountSessionSnap(body: unknown): AccountSessionSnap | null {
  if (!body || typeof body !== 'object') return null;
  const row = body as Record<string, unknown>;
  if (typeof row.open !== 'boolean') return null;
  const session: CotoSession = row.session === 'in' || row.session === 'out' ? row.session : 'unknown';
  const since = typeof row.since === 'number' && Number.isFinite(row.since) ? row.since : null;
  const last = row.open ? null : lastSession(row.last);
  return last ? { open: row.open, session, since, last } : { open: row.open, session, since };
}
