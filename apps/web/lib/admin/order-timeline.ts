/**
 * Rows for the admin order timeline (#278). Pure, so the order and the labels
 * are testable without a browser. A row never shows more than what the event
 * already holds: kinds, codes, counts, ids and the admin stamp.
 */
export interface TimelineEvent {
  source: string;
  seq: number | null;
  kind: string;
  at: number;
  detail: Record<string, unknown>;
}

export interface TimelineRow {
  key: string;
  at: number;
  time: string;
  source: 'Web' | 'Sandbox';
  actor: string | null;
  label: string;
  facts: string;
}

const LABELS: Record<string, string> = {
  quote: 'Cotización',
  basket_locked: 'Changuito fijado',
  basket_line: 'Línea',
  replay_linked: 'Replay vinculado',
  open_signed: 'Escrow firmado',
  open_confirmed: 'Escrow abierto',
  account_queued: 'En cola por una cuenta',
  account_acquired: 'Cuenta asignada',
  job_started: 'Compra iniciada',
  phase: 'Fase',
  line_result: 'Resultado de línea',
  basket_diff: 'Total en caja',
  operator_alerted: 'Operador avisado',
  operator_takeover: 'Control tomado',
  operator_handback: 'Control devuelto',
  operator_resume: 'Reanudado',
  operator_finish: 'Compra a mano',
  operator_resolve: 'Resuelto a mano',
  operator_input: 'Visor cerrado',
  operator_otp: 'Código',
  operator_outcome: 'Espera terminada',
  shopper_answer: 'Respuesta del comprador',
  job_end: 'Compra terminada',
  close_attempt: 'Cierre fallido',
  closed: 'Pedido cerrado',
  account_released: 'Cuenta liberada',
  alert_sent: 'Alerta enviada',
};

const FACT_KEYS = [
  'phase', 'outcome', 'reason', 'chain', 'count', 'line', 'sku', 'quantity', 'centavos', 'deltaCentavos',
  'pageKind', 'kind', 'clicks', 'keys', 'ms', 'account', 'jobId',
] as const;

function actorOf(event: TimelineEvent): string | null {
  if (event.kind === 'shopper_answer') return 'comprador';
  if (!event.kind.startsWith('operator_')) return null;
  const admin = event.detail.admin;
  return typeof admin === 'string' && /^[0-9a-f]{12}$/.test(admin) ? `operador ${admin}` : 'operador';
}

function factsOf(detail: Record<string, unknown>): string {
  const out: string[] = [];
  for (const key of FACT_KEYS) {
    const value = detail[key];
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    out.push(`${key}=${value}`);
  }
  return out.join(' · ');
}

function clock(at: number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(11, 19);
}

export function timelineRows(events: readonly TimelineEvent[]): TimelineRow[] {
  return [...events]
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.at - b.event.at || a.index - b.index)
    .map(({ event, index }) => ({
      key: `${event.source}:${event.seq ?? `w${index}`}:${event.kind}`,
      at: event.at,
      time: clock(event.at),
      source: event.source === 'sandbox' ? 'Sandbox' as const : 'Web' as const,
      actor: actorOf(event),
      label: LABELS[event.kind] ?? event.kind,
      facts: factsOf(event.detail ?? {}),
    }));
}

/** The replay link, only for a PostHog URL the server built. */
export function replayLink(replayUrl: unknown): string | null {
  return typeof replayUrl === 'string' && /^https:\/\/us\.posthog\.com\/project\/\d+\/replay\/[0-9a-f-]{36}$/i.test(replayUrl)
    ? replayUrl
    : null;
}
