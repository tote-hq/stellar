'use client';

import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';

type Chain = 'dia' | 'coto';
type Kind = 'otp' | 'bank_push' | 'captcha' | 'card' | 'unknown';

interface Challenge {
  id: string;
  kind: Kind;
  audience: 'operator';
  expires_at: number;
  label: string;
  orderId: string;
  accountId: string;
  chain: Chain;
}

interface AccountRow {
  id: string;
  chain: Chain;
  status: 'free' | 'busy' | 'paused' | 'off';
  currentOrder: string | null;
}

interface ChainCaps {
  spentCentavos: number;
  perOrderCentavos: number;
  dailyCentavos: number;
}

interface ModeChip {
  mode: string;
  reason?: string;
}

interface QueueRow {
  chain: Chain;
  orderId: string;
  position: number;
}

interface ConsoleBody {
  challenges?: Challenge[];
  accounts?: AccountRow[];
  caps?: { dia: ChainCaps; coto: ChainCaps };
  modes?: { dia: ModeChip; coto: ModeChip };
  queue?: QueueRow[];
}

const DIA_MODES = ['off', 'mock', 'dry_run', 'self', 'operator'] as const;
const COTO_MODES = ['off', 'mock', 'operator'] as const;

const TARGET: CSSProperties = { minHeight: 44, minWidth: 44 };
const SECTION: CSSProperties = { margin: '0 0 1.5rem' };
const CELL: CSSProperties = { textAlign: 'left', padding: '0.5rem 0.75rem', verticalAlign: 'top' };

const STATUS_LABEL: Record<AccountRow['status'], string> = {
  free: 'libre',
  busy: 'ocupada',
  paused: 'pausada',
  off: 'apagada',
};

const MODE_LABEL: Record<string, string> = {
  off: 'apagado',
  mock: 'simulado',
  dry_run: 'prueba',
  self: 'cuenta propia',
  operator: 'operador',
};

function pesos(centavos: number): string {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(centavos / 100);
}

function chainName(chain: Chain): string {
  return chain === 'dia' ? 'Día' : 'Coto';
}

export default function OperatorConsole() {
  const [csrf, setCsrf] = useState('');
  const [body, setBody] = useState<ConsoleBody>({});
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [modes, setModes] = useState<{ dia: string; coto: string }>({ dia: 'off', coto: 'off' });

  useEffect(() => {
    let stop = false;
    const pull = async () => {
      const session = await fetch('/api/admin/session', { cache: 'no-store' });
      if (!session.ok) return;
      const token = (await session.json()) as { csrf?: string };
      if (!stop && token.csrf) setCsrf(token.csrf);
      const res = await fetch('/api/admin/challenges', { cache: 'no-store' });
      if (!res.ok) return;
      const next = (await res.json()) as ConsoleBody;
      if (stop) return;
      setBody(next);
      setModes({
        dia: next.modes?.dia.mode ?? 'off',
        coto: next.modes?.coto.mode ?? 'off',
      });
    };
    void pull();
    const timer = setInterval(() => void pull(), 3000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);

  async function sendCode(challenge: Challenge, event: FormEvent) {
    event.preventDefault();
    setError(null);
    const code = (codes[challenge.id] ?? '').trim();
    const res = await fetch(`/api/admin/orders/${challenge.orderId}/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ challengeId: challenge.id, code }),
    });
    if (!res.ok) {
      setError('No pudimos enviar el código.');
      return;
    }
    const sent = (await res.json()) as { result?: string };
    if (sent.result !== 'accepted') {
      setError('El código no fue aceptado.');
      return;
    }
    setCodes((current) => ({ ...current, [challenge.id]: '' }));
    setBody((current) => ({
      ...current,
      challenges: (current.challenges ?? []).filter((item) => item.id !== challenge.id),
    }));
  }

  async function saveMode(chain: Chain) {
    setError(null);
    const res = await fetch('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ chain, mode: modes[chain] }),
    });
    if (!res.ok) setError('No pudimos guardar el modo.');
  }

  const challenges = body.challenges ?? [];
  const accounts = body.accounts ?? [];
  const queue = body.queue ?? [];

  return (
    <main data-testid="operator-console" style={{ height: '100dvh', overflow: 'auto', padding: '1.5rem 2rem', color: 'var(--text)' }}>
      <header style={{ display: 'flex', gap: '1rem', alignItems: 'center', flexWrap: 'wrap', margin: '0 0 1rem' }}>
        <h1 style={{ margin: 0 }}>Consola</h1>
        <a href="/" style={TARGET}>Pedidos</a>
        {(['dia', 'coto'] as const).map((chain) => {
          const chip = body.modes?.[chain];
          return (
            <span key={chain} data-testid={`operator-mode-chip-${chain}`} style={{ ...TARGET, display: 'inline-flex', alignItems: 'center' }}>
              {chainName(chain)} · {chip?.mode ?? '…'}
              {chip?.reason ? ` · ${chip.reason}` : ''}
            </span>
          );
        })}
      </header>

      <section style={SECTION} aria-labelledby="operator-challenges-title">
        <h2 id="operator-challenges-title">Desafíos</h2>
        {error ? <p role="alert">{error}</p> : null}
        <div data-testid="operator-challenge-queue">
          {challenges.map((challenge) => (
            <article key={challenge.id} data-testid="operator-challenge" data-kind={challenge.kind} style={{ margin: '0 0 1rem', padding: '0.75rem', background: 'var(--surface)', borderRadius: 'var(--radius)' }}>
              <p style={{ margin: '0 0 0.5rem' }}>
                {chainName(challenge.chain)} · {challenge.label}
              </p>
              {challenge.kind === 'otp' ? (
                <form onSubmit={(event) => void sendCode(challenge, event)}>
                  <label htmlFor={`code-${challenge.id}`}>Código</label>
                  <input
                    id={`code-${challenge.id}`}
                    data-testid="operator-challenge-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    value={codes[challenge.id] ?? ''}
                    onChange={(event) => setCodes((current) => ({ ...current, [challenge.id]: event.target.value }))}
                    style={{ ...TARGET, margin: '0 0.5rem', color: 'var(--text)', background: 'var(--surface)' }}
                  />
                  <button type="submit" className="btn" data-testid="operator-challenge-send">
                    Enviar
                  </button>
                </form>
              ) : null}
              {challenge.kind === 'captcha' || challenge.kind === 'card' || challenge.kind === 'unknown' ? (
                <a className="btn" data-testid="operator-challenge-open" href={`/orders/${challenge.orderId}`}>
                  Abrir navegador
                </a>
              ) : null}
              {challenge.kind === 'bank_push' ? (
                <p data-testid="operator-challenge-wait" style={{ margin: 0 }}>
                  Esperá la aprobación del banco.
                </p>
              ) : null}
            </article>
          ))}
        </div>
      </section>

      <section style={SECTION} aria-labelledby="operator-accounts-title">
        <h2 id="operator-accounts-title">Cuentas</h2>
        <table data-testid="operator-accounts" style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th scope="col" style={CELL}>Cuenta</th>
              <th scope="col" style={CELL}>Cadena</th>
              <th scope="col" style={CELL}>Estado</th>
              <th scope="col" style={CELL}>Pedido</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((account) => (
              <tr key={account.id} data-testid="operator-account">
                <td style={CELL}>{account.id}</td>
                <td style={CELL}>{chainName(account.chain)}</td>
                <td style={CELL}>{STATUS_LABEL[account.status]}</td>
                <td style={{ ...CELL, overflowWrap: 'anywhere' }}>{account.currentOrder}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section style={SECTION} aria-labelledby="operator-caps-title">
        <h2 id="operator-caps-title">Topes</h2>
        <p>Los topes se cambian con el comando de configuración.</p>
        {(['dia', 'coto'] as const).map((chain) => {
          const caps = body.caps?.[chain];
          if (!caps) return null;
          return (
            <p key={chain} data-testid={`operator-caps-${chain}`}>
              {chainName(chain)}: gastado hoy {pesos(caps.spentCentavos)}, tope por pedido {pesos(caps.perOrderCentavos)}, tope diario {pesos(caps.dailyCentavos)}
            </p>
          );
        })}
      </section>

      <section style={SECTION} aria-labelledby="operator-modes-title">
        <h2 id="operator-modes-title">Modo</h2>
        {(['dia', 'coto'] as const).map((chain) => {
          const options = chain === 'dia' ? DIA_MODES : COTO_MODES;
          return (
            <form
              key={chain}
              style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', margin: '0 0 0.75rem' }}
              onSubmit={(event) => {
                event.preventDefault();
                void saveMode(chain);
              }}
            >
              <label htmlFor={`mode-${chain}`}>Modo de {chainName(chain)}</label>
              <select
                id={`mode-${chain}`}
                data-testid={`operator-mode-${chain}`}
                value={modes[chain]}
                onChange={(event) => setModes((current) => ({ ...current, [chain]: event.target.value }))}
                style={TARGET}
              >
                {options.map((mode) => (
                  <option key={mode} value={mode}>
                    {MODE_LABEL[mode]}
                  </option>
                ))}
              </select>
              <button type="submit" className="btn" data-testid={`operator-mode-save-${chain}`}>
                Guardar
              </button>
            </form>
          );
        })}
      </section>

      <section style={SECTION} aria-labelledby="operator-queue-title">
        <h2 id="operator-queue-title">Cola</h2>
        <ol data-testid="operator-queue">
          {queue.map((row) => (
            <li key={`${row.chain}-${row.orderId}`} data-testid="operator-queue-row">
              {chainName(row.chain)} · posición {row.position} · {row.orderId}
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
