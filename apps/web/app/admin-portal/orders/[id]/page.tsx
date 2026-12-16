'use client';

import { use, useEffect, useRef, useState } from 'react';

import styles from '../../admin.module.css';
import { controlView, type OperatorControl } from '../../../../lib/admin/control-view.ts';
import { applyViewerEvent, type ViewerPhase } from '../../../../lib/admin/loading.ts';
import { replayLink, timelineRows, type TimelineEvent } from '../../../../lib/admin/order-timeline.ts';
import { VIEWER_BLANK_NOTE, viewerConnectMessage, viewerFrameReady, viewerLoadNote, viewerReadyFromFrame } from '../../../../lib/admin/viewer-connect.ts';

/**
 * The admin plate stays a light chip in either color scheme, same ink as the
 * loading line, so the badge text stays AA when the OS is dark. Tone is a
 * bar beside the words, never the only signal.
 */
const CONTROL_CSS = `
.admin-control-plate {
  margin: 12px 0;
  padding: 12px;
  background: #fafaf7;
  color: #2a1a14;
  border: 1px solid #c4b5a8;
  border-radius: 12px;
}
.admin-control-badge {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  margin: 0 0 8px;
  padding: 4px 12px;
  border-radius: 999px;
  background: #fafaf7;
  color: #2a1a14;
  border: 1px solid #a8a29e;
  font-weight: 700;
}
.admin-control-badge[data-tone="agent"] { box-shadow: inset 4px 0 0 #166534; border-color: #166534; }
.admin-control-badge[data-tone="human"] { box-shadow: inset 4px 0 0 #1e3a8a; border-color: #1e3a8a; }
.admin-control-note { margin: 0 0 8px; }
.admin-control-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.admin-control-actions button {
  min-height: 44px;
  min-width: 44px;
  padding: 0 12px;
  background: #2a1a14;
  color: #fafaf7;
  border: 1px solid #2a1a14;
  border-radius: 8px;
  font: inherit;
  font-weight: 700;
}
.admin-control-actions button:disabled {
  background: #fafaf7;
  color: #44403c;
  border-color: #44403c;
}
.admin-control-actions button:focus-visible {
  outline: 2px solid #1e3a8a;
  outline-offset: 2px;
}
@media (prefers-color-scheme: dark) {
  .admin-control-plate,
  .admin-control-badge,
  .admin-control-actions button:disabled {
    background: #fafaf7;
    color: #2a1a14;
  }
  .admin-control-actions button:disabled { color: #44403c; }
  .admin-control-actions button {
    background: #2a1a14;
    color: #fafaf7;
  }
}
`;

type ControlSnap = { control: OperatorControl; phase: string | null };

function readControl(body: { control?: unknown; phase?: unknown }): ControlSnap {
  const control = body.control === 'agent' || body.control === 'human' ? body.control : null;
  return { control, phase: typeof body.phase === 'string' ? body.phase : null };
}

/** A little longer than the server's viewer fetch, so a slow sandbox still answers. */
const VIEWER_OPEN_MS = 8_000;

function viewerNote(reason: string | undefined, failed: boolean): string {
  if (!failed && reason === 'closed') return 'La pantalla ya no está abierta.';
  return 'La pantalla no respondió. Probá de nuevo.';
}

export default function AdminOrder({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [csrf, setCsrf] = useState('');
  const [label, setLabel] = useState('');
  const [src, setSrc] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [screenNote, setScreenNote] = useState<string | null>(null);
  const [viewer, setViewer] = useState<ViewerPhase>('idle');
  const [resumeNote, setResumeNote] = useState<string | null>(null);
  const [controlSnap, setControlSnap] = useState<ControlSnap>({ control: null, phase: null });
  const [controlPending, setControlPending] = useState(false);
  const [timeline, setTimeline] = useState<{ events: TimelineEvent[]; replayUrl: string | null } | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const pending = useRef<{ url: string; jobId: string; ticket: string } | null>(null);
  const srcSetAt = useRef<number | null>(null);
  const readyAt = useRef<number | null>(null);
  const srcRef = useRef('');
  srcRef.current = src;

  useEffect(() => {
    let stop = false;
    const load = () => {
      void fetch(`/api/admin/orders/${id}/events`, { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : null))
        .then((body: { events?: TimelineEvent[]; replayUrl?: unknown } | null) => {
          if (stop || !body || !Array.isArray(body.events)) return;
          setTimeline({ events: body.events, replayUrl: replayLink(body.replayUrl) });
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 10_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [id]);

  useEffect(() => {
    void fetch('/api/admin/session', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { csrf?: string } | null) => {
        if (body?.csrf) setCsrf(body.csrf);
      });
  }, []);

  const openViewerRef = useRef(openViewer);
  openViewerRef.current = openViewer;

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const waiting = pending.current;
      const viewerUrl = waiting?.url || srcRef.current;
      if (!viewerUrl) return;
      if (!viewerReadyFromFrame(event, frame.current?.contentWindow ?? null, viewerUrl)) return;
      if (viewerFrameReady(waiting != null) === 'reopen') {
        openViewerRef.current();
        return;
      }
      if (!waiting) return;
      readyAt.current = Date.now();
      setViewer((phase) => applyViewerEvent(phase, 'ready'));
      const { origin, message } = viewerConnectMessage(waiting.url, waiting.jobId, waiting.ticket);
      frame.current?.contentWindow?.postMessage(message, origin);
      pending.current = null;
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!src) return;
    frame.current?.scrollIntoView({ block: 'nearest' });
    const handle = window.setTimeout(() => {
      const note = viewerLoadNote(readyAt.current, srcSetAt.current, Date.now());
      if (note) {
        setScreenNote(note);
        setViewer((phase) => applyViewerEvent(phase, 'note'));
      }
    }, 6_000);
    return () => window.clearTimeout(handle);
  }, [src]);

  useEffect(() => {
    let gone = false;
    const load = () => {
      void fetch(`/api/admin/orders/${id}/control`, { cache: 'no-store' })
        .then(async (res) => {
          if (!res.ok || gone) return;
          const body = (await res.json()) as { control?: unknown; phase?: unknown };
          if (gone) return;
          setControlSnap(readControl(body));
        })
        .catch(() => {});
    };
    load();
    const handle = window.setInterval(load, 2000);
    return () => {
      gone = true;
      window.clearInterval(handle);
    };
  }, [id]);

  function openViewer() {
    setScreenNote(null);
    setViewer((phase) => applyViewerEvent(phase, 'open'));
    void fetch(`/api/admin/orders/${id}/viewer`, { cache: 'no-store', signal: AbortSignal.timeout(VIEWER_OPEN_MS) })
      .then(async (res) => {
        if (!res.ok) return { failed: true as const, body: null };
        const body = (await res.json()) as { url?: string | null; ticket?: string; jobId?: string; reason?: string };
        return { failed: false as const, body };
      })
      .then((got) => {
        const body = got.body;
        if (got.failed || !body?.url || !body.ticket || !body.jobId) {
          pending.current = null;
          setSrc('');
          setScreenNote(viewerNote(body?.reason, got.failed));
          setViewer((phase) => applyViewerEvent(phase, 'note'));
          return;
        }
        setScreenNote(null);
        const next = { url: body.url, jobId: body.jobId, ticket: body.ticket };
        const live = frame.current?.contentWindow;
        if (src && src === body.url && live && pending.current === null) {
          const { origin, message } = viewerConnectMessage(body.url, body.jobId, body.ticket);
          live.postMessage(message, origin);
          // This frame already said ready once, so no new message ends the wait.
          setViewer((phase) => applyViewerEvent(phase, 'ready'));
          frame.current?.scrollIntoView({ block: 'nearest' });
          return;
        }
        pending.current = next;
        if (src !== body.url) {
          srcSetAt.current = Date.now();
          readyAt.current = null;
          setSrc(body.url);
        }
      })
      .catch(() => {
        pending.current = null;
        setSrc('');
        setScreenNote('La pantalla no respondió. Probá de nuevo.');
        setViewer((phase) => applyViewerEvent(phase, 'note'));
      });
  }

  function resumeWorker() {
    setResumeNote(null);
    void fetch(`/api/admin/orders/${id}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
    })
      .then(async (res) => {
        if (!res.ok) return 'rejected';
        const body = (await res.json()) as { result?: string };
        return body.result === 'accepted' ? 'accepted' : 'rejected';
      })
      .then((result) => {
        setResumeNote(result === 'accepted' ? 'Listo, el agente sigue.' : 'No había nada para continuar.');
      })
      .catch(() => {
        setResumeNote('No había nada para continuar.');
      });
  }

  function sendControl(to: 'human' | 'agent') {
    setControlPending(true);
    void fetch(`/api/admin/orders/${id}/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ to }),
    })
      .then(async (res) => {
        if (!res.ok) return;
        const body = (await res.json()) as { control?: unknown; phase?: unknown };
        setControlSnap(readControl(body));
      })
      .finally(() => setControlPending(false));
  }

  const view = controlView(controlSnap, controlPending);
  const take = view.buttons.find((button) => button.testId === 'admin-take-control');
  const handBack = view.buttons.find((button) => button.testId === 'admin-hand-back');

  return (
    <main data-testid="admin-order" style={{ maxWidth: 40 * 16, margin: '2rem auto', fontFamily: 'system-ui, sans-serif' }}>
      <style>{CONTROL_CSS}</style>
      <h1>Pedido</h1>
      <p>{id}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          void fetch(`/api/admin/orders/${id}/prompt`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ label }),
          }).then(async (res) => {
            if (res.status === 409) setError('Ya hay una pregunta pendiente.');
            else if (!res.ok) setError('No pudimos enviar la pregunta.');
            else setLabel('');
          });
        }}
      >
        <label htmlFor="admin-ask">Pregunta</label>
        <input
          id="admin-ask"
          data-testid="admin-request-field"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          style={{ minHeight: 44 }}
        />
        <button type="submit" style={{ minHeight: 44, minWidth: 44 }}>
          Enviar pregunta
        </button>
      </form>
      {error ? <p role="alert">{error}</p> : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button
          type="button"
          data-testid="admin-open-viewer"
          style={{ minHeight: 44, minWidth: 44 }}
          onClick={openViewer}
        >
          Abrir la pantalla
        </button>
        <button
          type="button"
          data-testid="admin-resume"
          style={{ minHeight: 44, minWidth: 44 }}
          onClick={resumeWorker}
        >
          Continuar
        </button>
      </div>
      {resumeNote ? (
        <p role="status" data-testid="admin-resume-status">
          {resumeNote}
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
          <button type="button" style={{ minHeight: 44, minWidth: 44 }} onClick={openViewer}>
            Reconectar
          </button>
        </p>
      ) : screenNote ? (
        <p role="status" data-testid="admin-viewer-status">
          {screenNote}
        </p>
      ) : null}
      <section className="admin-control-plate" aria-label="Control de la compra">
        <p data-testid="admin-control-badge" data-tone={view.tone ?? 'none'} className="admin-control-badge">
          {view.badge}
        </p>
        {view.note ? (
          <p role="status" className="admin-control-note">
            {view.note}
          </p>
        ) : null}
        <div className="admin-control-actions">
          {take ? (
            <button type="button" data-testid="admin-take-control" disabled={!take.enabled} onClick={() => sendControl('human')}>
              Tomar control
            </button>
          ) : null}
          {handBack ? (
            <button type="button" data-testid="admin-hand-back" disabled={!handBack.enabled} onClick={() => sendControl('agent')}>
              Devolver al agente
            </button>
          ) : null}
        </div>
      </section>
      {src ? (
        <iframe
          ref={frame}
          src={src}
          title="Pantalla de Coto"
          data-testid="admin-coto-viewer"
          referrerPolicy="origin"
          sandbox="allow-scripts allow-same-origin"
          style={{ width: '100%', height: 'min(70dvh, 760px)', minHeight: 380, border: '1px solid #64748b' }}
        />
      ) : null}
      <section data-testid="admin-order-timeline" aria-label="Línea de tiempo" style={{ margin: '16px 0' }}>
        <h2 style={{ fontSize: '1.1rem' }}>Línea de tiempo</h2>
        {timeline?.replayUrl ? (
          <p>
            <a data-testid="admin-replay-link" href={timeline.replayUrl} rel="noreferrer">
              Ver replay de la sesión
            </a>
          </p>
        ) : null}
        {timeline === null ? (
          <p role="status">Cargando eventos…</p>
        ) : timeline.events.length === 0 ? (
          <p>Todavía no hay eventos para este pedido.</p>
        ) : (
          <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {timelineRows(timeline.events).map((row) => (
              <li key={row.key} data-testid="admin-timeline-row" style={{ padding: '6px 0', borderBottom: '1px solid #d6d3d1' }}>
                <time style={{ fontVariantNumeric: 'tabular-nums' }}>{row.time}</time>{' '}
                <strong>{row.label}</strong> <span>· {row.source}</span>
                {row.actor ? <span> · {row.actor}</span> : null}
                {row.facts ? <div style={{ fontSize: '0.9rem', color: 'inherit', opacity: 0.85 }}>{row.facts}</div> : null}
              </li>
            ))}
          </ol>
        )}
      </section>
    </main>
  );
}
