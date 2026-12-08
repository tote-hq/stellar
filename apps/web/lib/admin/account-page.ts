/**
 * Header, screen button, and viewer size for one operator account page.
 * Pure: the page paints these and does not send a price or a name of its own.
 */
import { accountSessionBadge, type AccountScreenStatus, type CotoSession } from './account-screen.ts';
import { controlView, type OperatorControl } from './control-view.ts';
import { accountName, accountStatusWord, chainLabel, shortOrderId, type AccountView } from './operator-desk.ts';

export interface AccountPageButton {
  label: 'Abrir pantalla' | 'Cerrar pantalla';
  disabled: boolean;
}

export interface AccountPageRow {
  label: string;
  value: string;
}

/** A width from here up is a desktop frame. The viewer is at least 900px tall. */
export const DESKTOP_WIDTH = 1024;

/** Height over width. 16:10 keeps a screen shape instead of a strip. */
export const VIEWER_ASPECT = 10 / 16;

/**
 * Open is refused while the pool says the account is busy or off.
 * A screen that is already open can still be closed.
 */
export function accountPageButton(status: AccountScreenStatus, open: boolean): AccountPageButton {
  if (open) return { label: 'Cerrar pantalla', disabled: false };
  if (status === 'busy' || status === 'off') return { label: 'Abrir pantalla', disabled: true };
  return { label: 'Abrir pantalla', disabled: false };
}

/** Same three sentences as the console card: iniciada, no iniciada, desconocida. */
export function accountPageBadge(session: CotoSession): string {
  return accountSessionBadge(session);
}

/**
 * Rows the account page shows above the viewer.
 * A busy account names the order and how long the lock has been held.
 * A free or paused account has no order and no lock age.
 */
export function accountPageRows(input: {
  account: AccountView;
  session: CotoSession;
  now: number;
  control?: OperatorControl;
  phase?: string | null;
}): AccountPageRow[] {
  const { account, now } = input;
  const rows: AccountPageRow[] = [
    { label: 'Cuenta', value: accountName(account.id) },
    { label: 'Cadena', value: chainLabel(account.chain) },
    { label: 'Estado', value: accountStatusWord(account.status) },
  ];
  if (account.status === 'busy') {
    rows.push({
      label: 'Pedido',
      value: account.currentOrder ? shortOrderId(account.currentOrder) : '#',
    });
    const minutes = account.lockedAt == null ? 0 : Math.max(0, Math.floor((now - account.lockedAt) / 60_000));
    rows.push({ label: 'Lock', value: `${minutes} min` });
  }
  rows.push({ label: 'Sesión', value: accountPageBadge(input.session) });
  rows.push({
    label: 'Control',
    value: controlView({ control: input.control ?? null, phase: input.phase }, false).badge,
  });
  return rows;
}

/**
 * Full content width, 16:10. Desktop widths are at least 900px tall.
 * Narrower widths keep the ratio and do not force that floor.
 */
export function viewerHeight(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 900;
  const fromRatio = Math.round(width * VIEWER_ASPECT);
  if (width >= DESKTOP_WIDTH) return Math.max(900, fromRatio);
  return fromRatio;
}
