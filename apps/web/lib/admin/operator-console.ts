/**
 * What the operator console may show.
 *
 * A challenge on the wire keeps id, kind, audience, deadline and label.
 * The field the worker fills, the code, and the viewer ticket never leave
 * this process (R1). Caps are read here and written with the CLI.
 */
import type { CheckoutCaps } from '../config.ts';
import { accountMap } from '../checkout/sandbox-instances.ts';
import { spendDay, type PoolAccount } from '../checkout/operator-pool.ts';

export {
  accountDetail,
  accountName,
  accountStatusTone,
  accountStatusWord,
  chainLabel,
  challengeTitle,
  expiryText,
  modeChipText,
  orderRows,
  shortOrderId,
} from './operator-desk.ts';

const OPERATOR_KINDS = ['otp', 'bank_push', 'captcha', 'card', 'unknown'] as const;

export type OperatorChallengeKind = (typeof OPERATOR_KINDS)[number];

export interface OperatorChallengeItem {
  id: string;
  kind: OperatorChallengeKind;
  audience: 'operator';
  expires_at: number;
  label: string;
  orderId: string;
  accountId: string;
  chain: 'dia' | 'coto';
}

export interface AccountPanelRow {
  id: string;
  chain: 'dia' | 'coto';
  /** `down` when a report was consulted and no instance named this account. */
  status: PoolAccount['status'] | 'down';
  /** Host of the reporting instance. Null when the caller did not ask, or no instance reported this account. */
  instance: string | null;
  currentOrder: string | null;
  lockedAt: number | null;
  /** Reason code. The console maps it to a sentence and never prints it. */
  pausedReason: string | null;
}

export interface ChainCaps {
  spentCentavos: number;
  perOrderCentavos: number;
  dailyCentavos: number;
}

export interface CapsPanel {
  dia: ChainCaps;
  coto: ChainCaps;
}

/**
 * Notification body for `needs_human`. Names the kind and never a value
 * from the store page. Kinds the check constraint does not have stay
 * `needs_human`; only the sentence changes.
 */
export function needsHumanBody(kind: string | undefined): string {
  if (kind === 'otp') return 'El pago pide un código SMS.';
  if (kind === 'bank_push') return 'El pago espera la aprobación del banco.';
  if (kind === 'captcha') return 'El pago pide un CAPTCHA.';
  if (kind === 'card') return 'El pago pide la tarjeta.';
  return 'El pago necesita a una persona.';
}

function isOperatorKind(kind: string): kind is OperatorChallengeKind {
  return (OPERATOR_KINDS as readonly string[]).includes(kind);
}

/** Operator challenges only. A shopper `question` is not a console card (R4). */
export function publicOperatorChallenge(input: {
  challenge: {
    id?: string;
    kind?: string;
    audience?: string;
    expires_at?: number;
    label?: string;
  };
  orderId: string;
  accountId: string;
  chain: 'dia' | 'coto';
}): OperatorChallengeItem | null {
  const challenge = input.challenge;
  if (challenge.audience !== 'operator') return null;
  if (!challenge.kind || !isOperatorKind(challenge.kind) || !challenge.id) return null;
  return {
    id: challenge.id,
    kind: challenge.kind,
    audience: 'operator',
    expires_at: typeof challenge.expires_at === 'number' ? challenge.expires_at : 0,
    label: typeof challenge.label === 'string' ? challenge.label : '',
    orderId: input.orderId,
    accountId: input.accountId,
    chain: input.chain,
  };
}

export function sortChallenges(items: OperatorChallengeItem[]): OperatorChallengeItem[] {
  return [...items].sort((a, b) => a.expires_at - b.expires_at);
}

/**
 * Status and the order the account holds. No person, login or address.
 *
 * Without `env`, the row is the pool view and `instance` is null. With
 * `env`, the host comes from what each instance reports. An account no
 * report names is `down`.
 */
export function accountsPanel(rows: readonly PoolAccount[]): AccountPanelRow[];
export function accountsPanel(
  rows: readonly PoolAccount[],
  env: NodeJS.ProcessEnv,
): Promise<AccountPanelRow[]>;
export function accountsPanel(
  rows: readonly PoolAccount[],
  env?: NodeJS.ProcessEnv,
): AccountPanelRow[] | Promise<AccountPanelRow[]> {
  if (env === undefined) return panelRows(rows, null);
  return accountMap(env).then((reported) => panelRows(rows, reported));
}

function instanceHost(base: string): string | null {
  try {
    const host = new URL(base).host;
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

function panelRows(
  rows: readonly PoolAccount[],
  reported: ReadonlyMap<string, string> | null,
): AccountPanelRow[] {
  return rows.map((row) => {
    const base = reported?.get(row.id) ?? null;
    const host = base == null ? null : instanceHost(base);
    const missing = reported != null && host == null;
    return {
      id: row.id,
      chain: row.chain,
      status: missing ? 'down' : row.status,
      instance: host,
      currentOrder: row.currentOrder,
      lockedAt: row.lockedAt,
      pausedReason: row.pausedReason,
    };
  });
}

/** Today's spend from the account rows, and the caps from the checkout row. */
export function capsPanel(
  rows: readonly PoolAccount[],
  caps: { dia: CheckoutCaps; coto: CheckoutCaps },
  now = Date.now(),
): CapsPanel {
  const day = spendDay(now);
  const spent = (chain: 'dia' | 'coto') =>
    rows.reduce((sum, row) => {
      if (row.chain !== chain || row.spentOn !== day) return sum;
      return sum + row.spentCentavos;
    }, 0);
  return {
    dia: {
      spentCentavos: spent('dia'),
      perOrderCentavos: caps.dia.per_order_centavos,
      dailyCentavos: caps.dia.daily_centavos,
    },
    coto: {
      spentCentavos: spent('coto'),
      perOrderCentavos: caps.coto.per_order_centavos,
      dailyCentavos: caps.coto.daily_centavos,
    },
  };
}
