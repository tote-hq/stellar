'use client';

import { use, useEffect, useRef, useState } from 'react';

import { AdminHeader, type ModeChip } from '../../../AdminHeader.tsx';
import styles from '../../../admin.module.css';
import {
  accountPageButton,
  accountPageRows,
  viewerHeight,
} from '../../../../../lib/admin/account-page.ts';
import {
  accountScreenRefusal,
  accountSessionSnap,
  type AccountSessionSnap,
} from '../../../../../lib/admin/account-screen.ts';
import { accountName, type AccountView } from '../../../../../lib/admin/operator-desk.ts';
import { applyViewerEvent, type ViewerPhase } from '../../../../../lib/admin/loading.ts';
import type { OperatorControl } from '../../../../../lib/admin/control-view.ts';
import {
  VIEWER_BLANK_NOTE,
  viewerConnectMessage,
  viewerFrameReady,
  viewerLoadNote,
  viewerReadyFromFrame,
} from '../../../../../lib/admin/viewer-connect.ts';

type ControlSnap = { control: OperatorControl; phase: string | null };

function viewerFailure(reason: string | undefined): string {
  if (reason === 'closed') return 'La pantalla ya no está abierta.';
  return 'La pantalla no respondió. Probá de nuevo.';
}

/**
 * One operator account, on its own page. Polling only reads.
 * The screen session opens when the button is pressed, not when the page loads.
 */
export default function AccountScreenPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [csrf, setCsrf] = useState('');
  const [account, setAccount] = useState<AccountView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [modes, setModes] = useState<{ dia?: ModeChip; coto?: ModeChip }>();
  const [snap, setSnap] = useState<AccountSessionSnap>({ open: false, session: 'unknown', since: null });
  const [control, setControl] = useState<ControlSnap>({ control: null, phase: null });
  const [now, setNow] = useState(() => Date.now());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [src, setSrc] = useState('');
  const [viewer, setViewer] = useState<ViewerPhase>('idle');
  const [screenNote, setScreenNote] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [width, setWidth] = useState(1440);
  const frame = useRef<HTMLIFrameElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const pendingTicket = useRef<{ url: string; jobId: string; ticket: string } | null>(null);
  const srcSetAt = useRef<number | null>(null);
  const readyAt = useRef<number | null>(null);
  const srcRef = useRef('');
  const opening = useRef(false);
  const live = useRef(false);
  const request = useRef(0);
  const togglePending = useRef(false);
  srcRef.current = src;
  live.current = snap.open;

  useEffect(() => {
    void fetch('/api/admin/session', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { csrf?: string } | null) => {
        if (body?.csrf) setCsrf(body.csrf);
      });
  }, []);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth || window.innerWidth);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let gone = false;
    const load = () => {
      void (async () => {
        const res = await fetch('/api/admin/challenges', { cache: 'no-store' });
        if (!res.ok || gone) return;
        const next = (await res.json()) as {
          accounts?: AccountView[];
          modes?: { dia?: ModeChip; coto?: ModeChip };
        };
        if (gone) return;
        const row = (next.accounts ?? []).find((item) => item.id === id) ?? null;
        setAccount(row);
        setModes(next.modes);
        setLoaded(true);
        try {
          const sessionRes = await fetch(`/api/admin/accounts/${encodeURIComponent(id)}/session`, {
            cache: 'no-store',
          });
          if (sessionRes.ok && !gone && !togglePending.current) {
            const nextSnap = accountSessionSnap(await sessionRes.json());
            if (nextSnap && !gone && !togglePending.current) setSnap(nextSnap);
          }
        } catch {
          // A missed poll leaves the last session on screen.
        }
        if (!row?.currentOrder) {
          if (!gone) setControl({ control: null, phase: null });
          return;
        }
        try {
          const controlRes = await fetch(
            `/api/admin/orders/${encodeURIComponent(row.currentOrder)}/control`,
            { cache: 'no-store' },
          );
          if (!controlRes.ok || gone) return;
          const body = (await controlRes.json()) as { control?: unknown; phase?: unknown };
          if (gone) return;
          const who = body.control === 'agent' || body.control === 'human' ? body.control : null;
          setControl({ control: who, phase: typeof body.phase === 'string' ? body.phase : null });
        } catch {
          // Keep the last control line.
        }
      })();
    };
    load();
    const handle = window.setInterval(load, 2000);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      gone = true;
      window.clearInterval(handle);
      window.clearInterval(clock);
    };
  }, [id]);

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
    if (!snap.open) {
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
    if (!csrf || srcRef.current || opening.current) return;
    const mine = request.current + 1;
    request.current = mine;
    opening.current = true;
    setScreenNote(null);
    setViewer((phase) => applyViewerEvent(phase, 'open'));
    void fetch(`/api/admin/accounts/${encodeURIComponent(id)}/viewer`, {
      cache: 'no-store',
      headers: { 'x-csrf-token': csrf },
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
  }, [snap.open, id, csrf, attempt]);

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

  async function toggleScreen(open: boolean) {
    setError('');
    setPending(true);
    togglePending.current = true;
    try {
      const res = await fetch(`/api/admin/accounts/${encodeURIComponent(id)}/session`, {
        method: open ? 'DELETE' : 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      });
      if (res.status === 409) {
        setError(accountScreenRefusal(409) ?? '');
        return;
      }
      if (!res.ok) {
        setError('No se pudo usar la pantalla.');
        return;
      }
      const nextSnap = accountSessionSnap(await res.json());
      if (nextSnap) setSnap(nextSnap);
    } catch {
      setError('No se pudo usar la pantalla.');
    } finally {
      togglePending.current = false;
      setPending(false);
    }
  }

  const rows = account
    ? accountPageRows({
        account,
        session: snap,
        now,
        control: control.control,
        phase: control.phase,
      })
    : [];
  const button = accountPageButton(account?.status ?? 'off', snap.open);
  const held = account?.status === 'busy' && !snap.open ? accountScreenRefusal(409) : null;
  const note = error || held;
  const height = viewerHeight(width);

  return (
    <main data-testid="account-screen-page" className={styles.page}>
      <AdminHeader current="console" modes={modes} loading={!loaded} />
      <div className={styles.pageHead}>
        <h1>{accountName(id)}</h1>
      </div>
      <div ref={host} style={{ width: '100%', padding: '0 28px 32px' }}>
        {!loaded ? (
          <p className={styles.loadingLine} data-testid="account-page-loading">
            <span className={styles.spinner} aria-hidden="true" />
            Cargando…
          </p>
        ) : null}
        {loaded && !account ? <p className={styles.muted}>El worker no reporta esta cuenta.</p> : null}
        {rows.length > 0 ? (
          <dl data-testid="account-page-header" style={{ margin: 0 }}>
            {rows.map((row) => (
              <div key={row.label} style={{ display: 'flex', gap: 12, minHeight: 32, alignItems: 'baseline' }}>
                <dt className={styles.muted} style={{ margin: 0, minWidth: 88 }}>{row.label}</dt>
                <dd className={styles.detail} style={{ margin: 0 }}>{row.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {loaded && account ? (
          <button
            type="button"
            className="btn"
            data-testid="account-page-screen"
            style={{ marginTop: 16 }}
            disabled={button.disabled || pending || csrf.length === 0}
            onClick={() => void toggleScreen(snap.open)}
          >
            {button.label}
          </button>
        ) : null}
        {note ? (
          <p role={error ? 'alert' : 'status'} className={styles.detail}>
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
            title={`Pantalla de ${accountName(id)}`}
            data-testid="admin-coto-viewer"
            referrerPolicy="origin"
            sandbox="allow-scripts allow-same-origin"
            style={{ width: '100%', height, border: '1px solid #64748b', marginTop: 8 }}
          />
        ) : null}
      </div>
    </main>
  );
}
