'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';

import { AdminHeader } from '../AdminHeader.tsx';
import styles from '../admin.module.css';
import {
  accountScreenButton,
  accountScreenRefusal,
  accountSessionBadge,
  accountSessionSnap,
  type AccountSessionSnap,
} from '../../../lib/admin/account-screen.ts';
import { applyViewerEvent, consoleChainState, nextWaitDraft, panelState, type ViewerPhase } from '../../../lib/admin/loading.ts';
import {
  VIEWER_BLANK_NOTE,
  viewerConnectMessage,
  viewerFrameReady,
  viewerLoadNote,
  viewerReadyFromFrame,
} from '../../../lib/admin/viewer-connect.ts';
import {
  accountDetail,
  accountName,
  accountStatusTone,
  accountStatusWord,
  chainLabel,
  challengeTitle,
  expiryText,
  orderRows,
  shortOrderId,
  type AccountView,
  type ConsoleChain,
} from '../../../lib/admin/operator-desk.ts';

type Kind = 'otp' | 'bank_push' | 'captcha' | 'card' | 'unknown';

interface Challenge {
  id: string;
  kind: Kind;
  audience: 'operator';
  expires_at: number;
  label: string;
  orderId: string;
  accountId: string;
  chain: ConsoleChain;
}

interface ChainCaps {
  spentCentavos: number;
  perOrderCentavos: number;
  dailyCentavos: number;
}

interface ModeChip {
  mode: string;
  reason?: string;
  operatorWaitMinutes?: number;
}

interface QueueRow {
  chain: ConsoleChain;
  orderId: string;
  position: number;
}

interface ConsoleBody {
  challenges?: Challenge[];
  accounts?: AccountView[];
  caps?: { dia: ChainCaps; coto: ChainCaps };
  modes?: { dia: ModeChip; coto: ModeChip };
  queue?: QueueRow[];
}

const DIA_MODES = ['off', 'mock', 'dry_run', 'self', 'operator'] as const;
const COTO_MODES = ['off', 'mock', 'operator'] as const;

const MODE_LABEL: Record<string, string> = {
  off: 'apagado',
  mock: 'simulado',
  dry_run: 'prueba',
  self: 'cuenta propia',
  operator: 'operador',
};

function toneClass(tone: 'neutral' | 'ok' | 'warn' | 'off'): string {
  if (tone === 'ok') return styles.toneOk;
  if (tone === 'warn') return styles.toneWarn;
  if (tone === 'off') return styles.toneOff;
  return styles.toneNeutral;
}

function pesos(centavos: number): string {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(centavos / 100);
}

function viewerFailure(reason: string | undefined): string {
  if (reason === 'closed') return 'La pantalla ya no está abierta.';
  return 'La pantalla no respondió. Probá de nuevo.';
}

function AccountScreenControl(props: {
  account: AccountView;
  snap: AccountSessionSnap | undefined;
  pending: boolean;
  csrf: string;
  error: string;
  onToggle: (id: string, open: boolean) => void;
}) {
  const open = props.snap?.open === true;
  const button = accountScreenButton(props.account.status, open);
  const held = props.account.status === 'busy' ? accountScreenRefusal(409) : null;
  const note = props.error || held;
  const [src, setSrc] = useState('');
  const [viewer, setViewer] = useState<ViewerPhase>('idle');
  const [screenNote, setScreenNote] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const pendingTicket = useRef<{ url: string; jobId: string; ticket: string } | null>(null);
  const srcSetAt = useRef<number | null>(null);
  const readyAt = useRef<number | null>(null);
  const srcRef = useRef('');
  const opening = useRef(false);
  const live = useRef(open);
  const request = useRef(0);
  srcRef.current = src;
  live.current = open;

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const waiting = pendingTicket.current;
      const viewerUrl = waiting?.url || srcRef.current;
      if (!viewerUrl) return;
      if (!viewerReadyFromFrame(event, frame.current?.contentWindow ?? null, viewerUrl)) return;
      if (viewerFrameReady(waiting != null) === 'reopen') {
        request.current += 1;
        opening.current = false;
        pendingTicket.current = null;
        srcRef.current = '';
        setSrc('');
        setAttempt((current) => current + 1);
        return;
      }
      if (!waiting) return;
      readyAt.current = Date.now();
      setViewer((phase) => applyViewerEvent(phase, 'ready'));
      const { origin, message } = viewerConnectMessage(waiting.url, waiting.jobId, waiting.ticket);
      frame.current?.contentWindow?.postMessage(message, origin);
      pendingTicket.current = null;
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!src) return;
    const handle = window.setTimeout(() => {
      const blank = viewerLoadNote(readyAt.current, srcSetAt.current, Date.now());
      if (blank) {
        setScreenNote(blank);
        setViewer((phase) => applyViewerEvent(phase, 'note'));
      }
    }, 6_000);
    return () => window.clearTimeout(handle);
  }, [src]);

  useEffect(() => {
    if (!open) {
      request.current += 1;
      opening.current = false;
      pendingTicket.current = null;
      srcSetAt.current = null;
      readyAt.current = null;
      srcRef.current = '';
      setSrc('');
      setScreenNote(null);
      setViewer('idle');
      return;
    }
    if (!props.csrf || srcRef.current || opening.current) return;
    const mine = request.current + 1;
    request.current = mine;
    opening.current = true;
    setScreenNote(null);
    setViewer((phase) => applyViewerEvent(phase, 'open'));
    void fetch(`/api/admin/accounts/${encodeURIComponent(props.account.id)}/viewer`, {
      cache: 'no-store',
      headers: { 'x-csrf-token': props.csrf },
      signal: AbortSignal.timeout(8_000),
    })
      .then(async (res) => {
        if (!res.ok) return { url: null, reason: 'unreachable' };
        return (await res.json()) as { url?: string | null; ticket?: string; jobId?: string; reason?: string };
      })
      .then((body) => {
        if (mine !== request.current || !live.current) return;
        opening.current = false;
        if (!body.url || !body.ticket || !body.jobId) {
          pendingTicket.current = null;
          setScreenNote(viewerFailure(body.reason));
          setViewer((phase) => applyViewerEvent(phase, 'note'));
          return;
        }
        pendingTicket.current = { url: body.url, jobId: body.jobId, ticket: body.ticket };
        srcSetAt.current = Date.now();
        readyAt.current = null;
        srcRef.current = body.url;
        setSrc(body.url);
      })
      .catch(() => {
        if (mine !== request.current || !live.current) return;
        opening.current = false;
        setScreenNote(viewerFailure('unreachable'));
        setViewer((phase) => applyViewerEvent(phase, 'note'));
      });
  }, [open, props.account.id, props.csrf, attempt]);

  function reconnect() {
    request.current += 1;
    opening.current = false;
    pendingTicket.current = null;
    srcSetAt.current = null;
    readyAt.current = null;
    srcRef.current = '';
    setSrc('');
    setScreenNote(null);
    setViewer('idle');
    setAttempt((current) => current + 1);
  }

  return (
    <>
      <p className={styles.detail} data-testid="admin-account-session">
        {accountSessionBadge(props.snap?.session ?? 'unknown')}
      </p>
      <button
        type="button"
        className="btn"
        data-testid="admin-account-screen"
        style={{ marginTop: 8 }}
        disabled={button.disabled || props.pending || props.csrf.length === 0}
        onClick={() => props.onToggle(props.account.id, open)}
      >
        {button.label}
      </button>
      {note ? (
        <p role={props.error ? 'alert' : 'status'} className={styles.detail}>
          {note}
        </p>
      ) : null}
      {viewer === 'opening' ? (
        <p role="status" data-testid="admin-viewer-loading" className={styles.loadingLine}>
          <span className={styles.spinner} aria-hidden="true" />
          Abriendo la pantalla…
        </p>
      ) : null}
      {viewer === 'failed' && screenNote === VIEWER_BLANK_NOTE ? (
        <p role="status" data-testid="admin-viewer-failed" className={styles.loadingLine}>
          {screenNote}{' '}
          <button type="button" className="btn" onClick={reconnect}>
            Reconectar
          </button>
        </p>
      ) : screenNote ? (
        <p role="status" data-testid="admin-viewer-status">
          {screenNote}
        </p>
      ) : null}
      {src ? (
        <iframe
          ref={frame}
          src={src}
          title={`Pantalla de ${accountName(props.account.id)}`}
          data-testid="admin-coto-viewer"
          referrerPolicy="origin"
          sandbox="allow-scripts allow-same-origin"
          style={{ width: '100%', height: 'min(70dvh, 760px)', minHeight: 380, border: '1px solid #64748b', marginTop: 8 }}
        />
      ) : null}
    </>
  );
}

export default function OperatorConsole() {
  const [csrf, setCsrf] = useState('');
  const [body, setBody] = useState<ConsoleBody>({});
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [resumeNote, setResumeNote] = useState<Record<string, string>>({});
  const [modes, setModes] = useState<{ dia: string; coto: string }>({ dia: 'off', coto: 'off' });
  const [loaded, setLoaded] = useState(false);
  const [waitMinutes, setWaitMinutes] = useState('');
  const waitSeen = useRef('');
  const [now, setNow] = useState(() => Date.now());
  const [sessions, setSessions] = useState<Record<string, AccountSessionSnap>>({});
  const [screenError, setScreenError] = useState<Record<string, string>>({});
  const [screenPending, setScreenPending] = useState<Record<string, boolean>>({});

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
      setLoaded(true);
      setModes({
        dia: next.modes?.dia.mode ?? 'off',
        coto: next.modes?.coto.mode ?? 'off',
      });
      const minutes = String(next.modes?.coto.operatorWaitMinutes ?? 30);
      const seen = waitSeen.current;
      setWaitMinutes((current) => nextWaitDraft(current, seen, minutes));
      waitSeen.current = minutes;
      const ids = (next.accounts ?? []).map((account) => account.id);
      const rows = await Promise.all(
        ids.map(async (id) => {
          try {
            const sessionRes = await fetch(`/api/admin/accounts/${encodeURIComponent(id)}/session`, {
              cache: 'no-store',
            });
            if (!sessionRes.ok) return null;
            const snap = accountSessionSnap(await sessionRes.json());
            return snap ? ([id, snap] as const) : null;
          } catch {
            return null;
          }
        }),
      );
      if (stop) return;
      setSessions((current) => {
        const merged = { ...current };
        let changed = false;
        for (const row of rows) {
          if (!row) continue;
          const prev = current[row[0]];
          if (prev && prev.open === row[1].open && prev.session === row[1].session && prev.since === row[1].since) continue;
          merged[row[0]] = row[1];
          changed = true;
        }
        return changed ? merged : current;
      });
    };
    void pull();
    const timer = setInterval(() => void pull(), 3000);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      stop = true;
      clearInterval(timer);
      clearInterval(clock);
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

  async function resumeChallenge(challenge: Challenge) {
    setError(null);
    let note = 'No había nada para continuar.';
    try {
      const res = await fetch(`/api/admin/orders/${challenge.orderId}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      });
      if (res.ok) {
        const body = (await res.json()) as { result?: string };
        if (body.result === 'accepted') note = 'Listo, el agente sigue.';
      }
    } catch {
      note = 'No había nada para continuar.';
    }
    setResumeNote((current) => ({ ...current, [challenge.id]: note }));
  }

  async function saveMode(chain: ConsoleChain) {
    setError(null);
    const res = await fetch('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ chain, mode: modes[chain] }),
    });
    if (!res.ok) setError('No pudimos guardar el modo.');
  }

  async function toggleScreen(accountId: string, open: boolean) {
    setScreenError((current) => ({ ...current, [accountId]: '' }));
    setScreenPending((current) => ({ ...current, [accountId]: true }));
    try {
      const res = await fetch(`/api/admin/accounts/${encodeURIComponent(accountId)}/session`, {
        method: open ? 'DELETE' : 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      });
      if (res.status === 409) {
        setScreenError((current) => ({ ...current, [accountId]: accountScreenRefusal(409) ?? '' }));
        return;
      }
      if (!res.ok) {
        setScreenError((current) => ({ ...current, [accountId]: 'No se pudo usar la pantalla.' }));
        return;
      }
      const snap = accountSessionSnap(await res.json());
      if (snap) setSessions((current) => ({ ...current, [accountId]: snap }));
    } catch {
      setScreenError((current) => ({ ...current, [accountId]: 'No se pudo usar la pantalla.' }));
    } finally {
      setScreenPending((current) => ({ ...current, [accountId]: false }));
    }
  }

  async function saveWait(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const minutes = Number(waitMinutes);
    const res = await fetch('/api/admin/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ chain: 'coto', operatorWaitMinutes: minutes }),
    });
    if (!res.ok) {
      setError('Esa espera no es válida.');
      return;
    }
    const saved = String(minutes);
    waitSeen.current = saved;
    setWaitMinutes(saved);
  }

  const challenges = [...(body.challenges ?? [])].sort((a, b) => a.expires_at - b.expires_at);
  const accounts = body.accounts ?? [];
  const queue = orderRows(accounts, challenges, body.queue ?? []);
  const cotoState = consoleChainState(loaded, body.modes?.coto?.mode);
  const accountPanel = panelState(loaded, accounts.length);
  const challengePanel = panelState(loaded, challenges.length);
  const queuePanel = panelState(loaded, queue.length);

  return (
    <main data-testid="operator-console" className={styles.page}>
      <AdminHeader current="console" modes={body.modes} loading={cotoState === 'loading'} />
      <div className={styles.pageHead}>
        <h1>Consola</h1>
      </div>
      <div className={styles.grid}>
        <section className={`${styles.col} ${styles.colAccounts}`} data-testid="operator-col-accounts" aria-labelledby="operator-accounts-title">
          <h2 id="operator-accounts-title">Cuentas de operador</h2>
          <div className={styles.stack} data-testid="operator-accounts">
            {accountPanel === 'loading' ? (
              <p className={styles.loadingLine} data-testid="operator-loading">
                <span className={styles.spinner} aria-hidden="true" />
                Cargando…
              </p>
            ) : null}
            {accountPanel === 'empty' ? <p className={styles.muted}>El worker no reporta cuentas.</p> : null}
            {accounts.map((account) => (
              <article key={account.id} className={styles.account} data-testid="operator-account">
                <div className={styles.accountTop}>
                  <strong>{accountName(account.id)}</strong>
                  <span className={`${styles.chip} ${toneClass(accountStatusTone(account.status))}`}>
                    {accountStatusWord(account.status)}
                  </span>
                </div>
                <p className={styles.detail}>{accountDetail(account, now)}</p>
                <AccountScreenControl
                  account={account}
                  snap={sessions[account.id]}
                  pending={screenPending[account.id] === true}
                  csrf={csrf}
                  error={screenError[account.id] ?? ''}
                  onToggle={(id, open) => void toggleScreen(id, open)}
                />
              </article>
            ))}
          </div>

          <h2 id="operator-caps-title" style={{ marginTop: 24 }}>Topes y apagado</h2>
          <div className={styles.card}>
            {(['coto', 'dia'] as const).map((chain) => {
              const caps = body.caps?.[chain];
              const options = chain === 'dia' ? DIA_MODES : COTO_MODES;
              const bothZero = caps != null && caps.perOrderCentavos === 0 && caps.dailyCentavos === 0;
              return (
                <div key={chain} className={styles.capBlock} data-testid={`operator-caps-${chain}`}>
                  <p style={{ margin: '0 0 8px', fontWeight: 700 }}>{chainLabel(chain)}</p>
                  {caps == null ? null : bothZero ? (
                    <p className={styles.detail}>Sin topes: no compra con operador.</p>
                  ) : (
                    <>
                      <p className={styles.capRow}>
                        <span>Gastado hoy</span>
                        <span>{pesos(caps.spentCentavos)} / {pesos(caps.dailyCentavos)}</span>
                      </p>
                      {caps.perOrderCentavos > 0 ? (
                        <p className={styles.capRow}>
                          <span>Tope por pedido</span>
                          <span>{pesos(caps.perOrderCentavos)}</span>
                        </p>
                      ) : null}
                    </>
                  )}
                  <form
                    className={styles.modeForm}
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveMode(chain);
                    }}
                  >
                    <label htmlFor={`mode-${chain}`}>Modo de {chainLabel(chain)}</label>
                    <select
                      id={`mode-${chain}`}
                      data-testid={`operator-mode-${chain}`}
                      value={loaded ? modes[chain] : ''}
                      disabled={!loaded}
                      onChange={(event) => setModes((current) => ({ ...current, [chain]: event.target.value }))}
                    >
                      {loaded ? options.map((mode) => (
                        <option key={mode} value={mode}>
                          {MODE_LABEL[mode]}
                        </option>
                      )) : (
                        <option value="">Cargando…</option>
                      )}
                    </select>
                    <button type="submit" className="btn" data-testid={`operator-mode-save-${chain}`} disabled={!loaded}>
                      Guardar
                    </button>
                  </form>
                  {chain === 'coto' ? (
                    <form className={styles.modeForm} onSubmit={(event) => void saveWait(event)}>
                      <label htmlFor="operator-wait-coto">Espera del operador (min)</label>
                      <input
                        id="operator-wait-coto"
                        data-testid="operator-wait-coto"
                        type="number"
                        min={5}
                        max={60}
                        inputMode="numeric"
                        value={loaded ? waitMinutes : ''}
                        disabled={!loaded}
                        onChange={(event) => setWaitMinutes(event.target.value)}
                      />
                      <button type="submit" className="btn" data-testid="operator-wait-save-coto" disabled={!loaded}>
                        Guardar
                      </button>
                    </form>
                  ) : null}
                </div>
              );
            })}
            <p className={styles.muted}>Los topes se cambian con el comando de configuración.</p>
          </div>
        </section>

        <section className={`${styles.col} ${styles.colChallenges}`} data-testid="operator-col-challenges" aria-labelledby="operator-challenges-title">
          <div className={styles.sectionHead}>
            <h2 id="operator-challenges-title">Desafíos esperando al operador</h2>
            <p className={styles.muted}>Ordenados por vencimiento</p>
          </div>
          {error ? <p role="alert">{error}</p> : null}
          <div className={styles.stack} data-testid="operator-challenge-queue">
            {challengePanel === 'loading' ? (
              <p className={styles.loadingLine} data-testid="operator-loading">
                <span className={styles.spinner} aria-hidden="true" />
                Cargando…
              </p>
            ) : null}
            {challengePanel === 'empty' ? (
              <p className={styles.muted}>No hay desafíos. Cuando una cuenta necesite un código o una aprobación, aparece acá.</p>
            ) : null}
            {challenges.map((challenge, index) => (
              <article
                key={challenge.id}
                data-testid="operator-challenge"
                data-kind={challenge.kind}
                className={index === 0 ? `${styles.card} ${styles.urgent}` : styles.card}
              >
                <div className={styles.accountTop}>
                  <p className={styles.queueTitle}>
                    <a href={`/orders/${challenge.orderId}`} title={challenge.orderId}>
                      {shortOrderId(challenge.orderId)}
                    </a>
                    {challengeTitle(challenge).slice(shortOrderId(challenge.orderId).length)}
                  </p>
                  <span className={`${styles.chip} ${styles.toneWarn}`}>{expiryText(challenge.expires_at, now)}</span>
                </div>
                <p className={styles.detail}>
                  {challenge.label} · Cuenta {accountName(challenge.accountId)}
                </p>
                {challenge.kind === 'otp' ? (
                  <form onSubmit={(event) => void sendCode(challenge, event)} style={{ marginTop: 10 }}>
                    <label htmlFor={`code-${challenge.id}`}>Código</label>
                    <input
                      id={`code-${challenge.id}`}
                      data-testid="operator-challenge-code"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={8}
                      value={codes[challenge.id] ?? ''}
                      onChange={(event) => setCodes((current) => ({ ...current, [challenge.id]: event.target.value }))}
                      className={styles.code}
                    />
                    <button type="submit" className="btn" data-testid="operator-challenge-send">
                      Enviar
                    </button>
                  </form>
                ) : null}
                {challenge.kind === 'captcha' || challenge.kind === 'card' || challenge.kind === 'unknown' ? (
                  <>
                    <p className={styles.detail}>
                      Resolvelo en el navegador en vivo. La cuenta queda pausada hasta entonces.{' '}
                      <a className="btn btn-ghost" data-testid="operator-challenge-open" href={`/orders/${challenge.orderId}`}>
                        Abrir navegador
                      </a>
                    </p>
                    <button
                      type="button"
                      className="btn"
                      data-testid="operator-challenge-resume"
                      style={{ minHeight: 44, marginTop: 8 }}
                      onClick={() => void resumeChallenge(challenge)}
                    >
                      Continuar
                    </button>
                    {resumeNote[challenge.id] ? (
                      <p role="status" className={styles.detail}>
                        {resumeNote[challenge.id]}
                      </p>
                    ) : null}
                  </>
                ) : null}
                {challenge.kind === 'bank_push' ? (
                  <p data-testid="operator-challenge-wait" className={styles.detail}>
                    Aprobá en el teléfono del operador. Nada que escribir acá.
                  </p>
                ) : null}
              </article>
            ))}
          </div>
        </section>

        <section className={`${styles.col} ${styles.colOrders}`} data-testid="operator-col-orders" aria-labelledby="operator-queue-title">
          <h2 id="operator-queue-title">Cola de pedidos</h2>
          <div className={styles.card} data-testid="operator-queue">
            {queuePanel === 'loading' ? (
              <p className={styles.loadingLine} data-testid="operator-loading">
                <span className={styles.spinner} aria-hidden="true" />
                Cargando…
              </p>
            ) : null}
            {queuePanel === 'empty' ? <p className={styles.muted}>No hay pedidos en curso.</p> : null}
            {queue.map((row) => (
              <div key={`${row.chip}-${row.orderId}`} className={styles.queueRow} data-testid="operator-queue-row">
                <div>
                  <p className={styles.queueTitle}>
                    <a href={`/orders/${row.orderId}`} title={row.orderId}>
                      {shortOrderId(row.orderId)} · {chainLabel(row.chain)}
                    </a>
                  </p>
                  <p className={styles.detail}>{row.detail}</p>
                </div>
                <span className={`${styles.chip} ${row.chip === 'Pagando' ? styles.toneWarn : styles.toneOff}`}>
                  {row.chip}
                </span>
              </div>
            ))}
          </div>
          <p className={styles.note}>Después de “Pagando”, un error nunca reintenta: primero se revisa “Mis pedidos” en Coto.</p>
        </section>
      </div>
    </main>
  );
}
