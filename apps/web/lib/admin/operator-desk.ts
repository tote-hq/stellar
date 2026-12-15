/**
 * Operator console copy. Pure, and free of the pool and the database,
 * so the client page can import it. operator-console.ts re-exports these.
 *
 * expires_at is epoch milliseconds. services/sandbox/coto_real.py builds
 * it from now + a millisecond ttl.
 */
import { shortOrderId } from './desk.ts';

export { shortOrderId };

export type ConsoleChain = 'dia' | 'coto';
export type AccountStatus = 'free' | 'busy' | 'paused' | 'off';

export interface AccountView {
  id: string;
  chain: ConsoleChain;
  status: AccountStatus;
  currentOrder: string | null;
  lockedAt: number | null;
  pausedReason: string | null;
  /** Job phase when the console has one. The queue chip is derived from it. */
  phase?: string | null;
}

export interface ChallengeView {
  id?: string;
  kind: string;
  expires_at: number;
  label?: string;
  orderId: string;
  accountId: string;
  chain: ConsoleChain;
}

export interface QueueView {
  chain: ConsoleChain;
  orderId: string;
  position: number;
}

export interface OrderRowView {
  orderId: string;
  chain: ConsoleChain;
  chip: string;
  detail: string;
}

const KIND_WORD: Record<string, string> = {
  otp: 'código por SMS',
  bank_push: 'aprobación en la app del banco',
  captcha: 'CAPTCHA',
  card: 'tarjeta',
  unknown: 'otra verificación',
};

const MODE_WORD: Record<string, string> = {
  off: 'apagado',
  mock: 'simulado',
  dry_run: 'prueba',
  self: 'cuenta propia',
  operator: 'operador',
};

const REASON_WORD: Record<string, string> = {
  bad_config: 'configuración inválida',
  not_configured: 'sin configurar',
  manual_unavailable: 'sin cuenta propia',
  no_operator_account: 'sin cuenta libre',
};

/** `coto-1` reads "Coto 1". `dia-1` reads "Día 1". */
export function accountName(id: string): string {
  const dash = id.indexOf('-');
  const head = dash === -1 ? id : id.slice(0, dash);
  const tail = dash === -1 ? '' : id.slice(dash + 1);
  const label = head === 'dia' ? 'Día' : head === 'coto' ? 'Coto' : head;
  return tail ? `${label} ${tail}` : label;
}

export function accountStatusWord(status: AccountStatus): string {
  if (status === 'busy') return 'Ocupada';
  if (status === 'free') return 'Libre';
  if (status === 'paused') return 'Pausada';
  return 'Apagada';
}

export function accountStatusTone(status: AccountStatus): 'neutral' | 'ok' | 'warn' | 'off' {
  if (status === 'busy') return 'neutral';
  if (status === 'free') return 'ok';
  if (status === 'paused') return 'warn';
  return 'off';
}

/**
 * One line under the account name. A pause reason becomes a sentence.
 * The raw reason code is never the line.
 */
export function accountDetail(row: AccountView, now: number): string {
  if (row.status === 'busy') {
    const id = row.currentOrder ? shortOrderId(row.currentOrder) : '#';
    const minutes = row.lockedAt == null ? 0 : Math.max(0, Math.floor((now - row.lockedAt) / 60_000));
    return `Comprando ${id} · lock desde hace ${minutes} min`;
  }
  if (row.status === 'paused') {
    if (row.pausedReason === 'unknown_outcome') {
      return 'Resultado desconocido: revisá Mis pedidos en Coto antes de liberarla.';
    }
    return 'Pausada';
  }
  if (row.status === 'off') return 'Apagada';
  return 'Lista para el próximo pedido';
}

export function challengeTitle(item: { orderId: string; chain: ConsoleChain; kind: string }): string {
  const chain = item.chain === 'dia' ? 'Día' : 'Coto';
  const word = KIND_WORD[item.kind] ?? 'otra verificación';
  return `${shortOrderId(item.orderId)} · ${chain} · ${word}`;
}

/** Countdown from expires_at. At zero and after, the chip reads Vencido. */
export function expiryText(expiresAt: number, now: number): string {
  const left = expiresAt - now;
  if (left <= 0) return 'Vencido';
  const total = Math.floor(left / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `Vence ${minutes}:${String(seconds).padStart(2, '0')}`;
}

function payingDetail(account: AccountView, kind: string | undefined): string {
  const name = accountName(account.id);
  if (kind === 'otp') return `${name} · esperando código`;
  if (kind === 'bank_push') return `${name} · 3DS en el banco`;
  if (kind === 'captcha') return `${name} · CAPTCHA`;
  if (kind === 'card') return `${name} · tarjeta`;
  return `${name} · comprando`;
}

/**
 * Queue chip from the job phase.
 * `needs_human` waits on a person, `payment` is the only "Pagando",
 * and `queued` is still in line. Every other phase names itself.
 */
export function phaseChip(phase: string): string {
  if (phase === 'needs_human') return 'Esperando al operador';
  if (phase === 'payment') return 'Pagando';
  if (phase === 'queued') return 'En cola';
  return `Comprando · ${phase}`;
}

/**
 * Paying rows first (busy accounts that hold an order), then the queue
 * by position. The chip comes from the job phase when the account has
 * one; without a phase it stays "Pagando", so a desk that has not learned
 * the phase yet does not change its chip. A challenge on that account
 * names what the row is waiting on.
 */
export function orderRows(
  accounts: readonly AccountView[],
  challenges: readonly { accountId: string; kind: string }[],
  queue: readonly QueueView[],
): OrderRowView[] {
  const paying: OrderRowView[] = [];
  for (const account of accounts) {
    if (account.status !== 'busy' || !account.currentOrder) continue;
    const challenge = challenges.find((item) => item.accountId === account.id);
    paying.push({
      orderId: account.currentOrder,
      chain: account.chain,
      chip: account.phase ? phaseChip(account.phase) : 'Pagando',
      detail: payingDetail(account, challenge?.kind),
    });
  }
  const waiting = [...queue]
    .sort((a, b) => a.position - b.position)
    .map((row) => ({
      orderId: row.orderId,
      chain: row.chain,
      chip: 'En cola' as const,
      detail: `Posición ${row.position} · pago del usuario retenido`,
    }));
  return [...paying, ...waiting];
}

/**
 * Spanish mode word. A reason is appended as words. The raw mode and the
 * raw reason code never appear.
 */
export function modeChipText(chip: { mode: string; reason?: string } | undefined): string {
  // Not knowing the mode is not "apagado": that word says checkout is down.
  if (!chip) return 'sin datos';
  const word = MODE_WORD[chip.mode] ?? 'otro';
  if (!chip.reason) return word;
  const reason = REASON_WORD[chip.reason];
  return reason ? `${word} · ${reason}` : word;
}

export function chainLabel(chain: ConsoleChain): string {
  return chain === 'dia' ? 'Día' : 'Coto';
}
