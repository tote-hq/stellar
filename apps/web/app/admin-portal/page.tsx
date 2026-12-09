'use client';

import { useEffect, useState, type CSSProperties } from 'react';

import { AdminHeader } from './AdminHeader.tsx';
import styles from './admin.module.css';
import { noteKindChip, relativeAge, shortOrderId, shortWallet, visibleNotes } from '../../lib/admin/desk.ts';

// Newest page first. Each entry is the `before` cursor of that page.
const FIRST_PAGE: (string | null)[] = [null];

interface Note {
  id: string;
  kind: string;
  orderId: string | null;
  body: string;
  createdAt: string;
  readAt: string | null;
  buyer?: string | null;
}

const NOTE_TIME = new Intl.DateTimeFormat('es-AR', {
  timeZone: 'America/Argentina/Buenos_Aires',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

const HEAD: CSSProperties = {
  position: 'sticky',
  top: 0,
  background: 'var(--surface)',
  textAlign: 'left',
  zIndex: 1,
  padding: '0.5rem 0.75rem',
};

function toneClass(tone: 'warn' | 'neutral' | 'ok'): string {
  if (tone === 'ok') return styles.toneOk;
  if (tone === 'warn') return styles.toneWarn;
  return styles.toneNeutral;
}

function noteTime(createdAt: string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return createdAt;
  return NOTE_TIME.format(date);
}

function statusBorder(readAt: string | null): string {
  return readAt ? '2px solid var(--ok)' : '2px solid var(--chg-sunflower)';
}

// The separate border model does not paint a border set on tr. The same
// status string is drawn on the outer cell edges so the row frame shows.
function cellEdges(border: string, place: 'start' | 'middle' | 'end'): CSSProperties {
  return {
    borderTop: border,
    borderBottom: border,
    borderLeft: place === 'start' ? border : '0',
    borderRight: place === 'end' ? border : '0',
    padding: '0.5rem 0.75rem',
    verticalAlign: 'top',
  };
}

export default function AdminDesk() {
  const [csrf, setCsrf] = useState('');
  const [notes, setNotes] = useState<Note[]>([]);
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [expired, setExpired] = useState(false);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [pages, setPages] = useState<(string | null)[]>(FIRST_PAGE);
  const [next, setNext] = useState<string | null>(null);
  const [unreadTotal, setUnreadTotal] = useState(0);
  const cursor = pages[pages.length - 1] ?? null;

  useEffect(() => {
    let stop = false;
    const pull = async () => {
      const session = await fetch('/api/admin/session', { cache: 'no-store' });
      if (session.status === 401) {
        if (!stop) setExpired(true);
        return;
      }
      if (!session.ok) {
        if (!stop) setPhase((current) => (current === 'ready' ? current : 'error'));
        return;
      }
      const token = (await session.json()) as { csrf?: string };
      if (!stop && token.csrf) setCsrf(token.csrf);
      const query = new URLSearchParams({ filter });
      if (cursor) query.set('before', cursor);
      const res = await fetch(`/api/admin/notifications?${query.toString()}`, { cache: 'no-store' });
      if (res.status === 401) {
        if (!stop) setExpired(true);
        return;
      }
      if (!res.ok) {
        if (!stop) setPhase((current) => (current === 'ready' ? current : 'error'));
        return;
      }
      const body = (await res.json()) as { notifications?: Note[]; unread?: number; next?: string | null };
      if (!stop) {
        const rows = body.notifications ?? [];
        setExpired(false);
        setPhase('ready');
        setNotes(rows);
        setNext(body.next ?? null);
        setUnreadTotal(
          typeof body.unread === 'number' ? body.unread : rows.filter((note) => note.readAt === null).length,
        );
      }
    };
    // The next poll starts 3 s after this one settles, so a slow request
    // never stacks up behind another.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      try {
        await pull();
      } catch {
        if (!stop) setPhase((current) => (current === 'ready' ? current : 'error'));
      }
      if (!stop) timer = setTimeout(() => void loop(), 3000);
    };
    void loop();
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      clearInterval(clock);
    };
  }, [attempt, filter, cursor]);

  const unread = unreadTotal;
  const shown = visibleNotes(notes, filter);

  return (
    <main data-testid="admin-notifications" className={styles.page}>
      <AdminHeader current="pedidos" />
      <div className={styles.pageHead}>
        <h1 id="admin-pedidos-title">Pedidos</h1>
        <span className={styles.muted}>{phase === 'ready' ? `${unread} sin atender` : '…'}</span>
      </div>
      {expired ? (
        <p role="alert" className={styles.deskWrap}>
          Tu sesión de operador venció. Volvé a entrar.
        </p>
      ) : (
        <>
          <div className={styles.filters}>
            <button
              type="button"
              className={styles.filter}
              data-testid="admin-filter-open"
              aria-pressed={filter === 'open'}
              onClick={() => {
                setFilter('open');
                setPages(FIRST_PAGE);
                setPhase('loading');
              }}
            >
              Sin atender
            </button>
            <button
              type="button"
              className={styles.filter}
              data-testid="admin-filter-all"
              aria-pressed={filter === 'all'}
              onClick={() => {
                setFilter('all');
                setPages(FIRST_PAGE);
                setPhase('loading');
              }}
            >
              Todos
            </button>
          </div>
          <div data-testid="admin-notifications-scroll" className={styles.deskWrap} style={{ overflowY: 'auto', maxHeight: 'calc(100dvh - 8rem)' }}>
            {phase === 'error' ? (
              <p role="alert">
                No pudimos cargar los pedidos.{' '}
                <button
                  type="button"
                  data-testid="admin-orders-retry"
                  style={{ minHeight: 44, minWidth: 44 }}
                  onClick={() => {
                    setPhase('loading');
                    setAttempt((current) => current + 1);
                  }}
                >
                  Reintentar
                </button>
              </p>
            ) : null}
            {phase === 'ready' && shown.length === 0 ? (
              <p>{filter === 'open' ? 'No hay pedidos para atender.' : 'Todavía no hay pedidos.'}</p>
            ) : null}
            <div className={styles.deskCard}>
              <table
                className={styles.deskTable}
                style={{ width: '100%', borderCollapse: 'separate', borderSpacing: '0 8px' }}
                aria-labelledby="admin-pedidos-title"
                aria-busy={phase === 'loading'}
              >
                <thead>
                  <tr>
                    <th scope="col" style={HEAD}>Estado</th>
                    <th scope="col" style={HEAD}>Pedido</th>
                    <th scope="col" style={HEAD}>Cliente</th>
                    <th scope="col" style={HEAD}>Hora</th>
                    <th scope="col" style={HEAD}>Listo</th>
                  </tr>
                </thead>
                <tbody>
                  {phase === 'loading' ? (
                    <tr data-testid="admin-orders-loading">
                      <td colSpan={5} style={{ padding: '0.75rem' }}>
                        <p className={styles.loadingLine}>
                          <span className={styles.spinner} aria-hidden="true" />
                          Cargando pedidos…
                        </p>
                      </td>
                    </tr>
                  ) : null}
                  {shown.map((note) => {
                    const border = statusBorder(note.readAt);
                    const chip = noteKindChip(note.kind);
                    const when = new Date(note.createdAt).getTime();
                    return (
                      <tr key={note.id} data-testid="admin-notification" style={{ border }}>
                        <td style={cellEdges(border, 'start')}>
                          {note.orderId ? <a href={`/orders/${note.orderId}`}>{note.body}</a> : <span>{note.body}</span>}
                          <span className={`${styles.chip} ${toneClass(chip.tone)} ${styles.kind}`}>{chip.word}</span>
                        </td>
                        <td
                          data-testid="admin-notification-order"
                          style={{ ...cellEdges(border, 'middle'), overflowWrap: 'anywhere' }}
                        >
                          {note.orderId ? (
                            <>
                              <span title={note.orderId}>{shortOrderId(note.orderId)}</span>
                              <button
                                type="button"
                                className={styles.copy}
                                onClick={() => {
                                  const id = note.orderId;
                                  if (!id) return;
                                  void navigator.clipboard.writeText(id).then(() => {
                                    setCopied(note.id);
                                    window.setTimeout(() => setCopied((current) => (current === note.id ? null : current)), 2000);
                                  });
                                }}
                              >
                                {copied === note.id ? 'Copiado' : 'Copiar'}
                              </button>
                            </>
                          ) : null}
                        </td>
                        <td data-testid="admin-notification-client" style={cellEdges(border, 'middle')}>
                          {note.buyer ? (
                            <span title={note.buyer}>{shortWallet(note.buyer)}</span>
                          ) : (
                            <span aria-label="Sin cliente">—</span>
                          )}
                        </td>
                        <td style={cellEdges(border, 'middle')}>
                          <time data-testid="admin-notification-time" dateTime={note.createdAt}>
                            {noteTime(note.createdAt)}
                          </time>
                          {Number.isNaN(when) ? null : <span className={styles.muted}> {relativeAge(when, now)}</span>}
                        </td>
                        <td style={cellEdges(border, 'end')}>
                          <button
                            type="button"
                            data-testid="admin-notification-read"
                            style={{ minHeight: 44, minWidth: 44 }}
                            aria-pressed={note.readAt !== null}
                            onClick={() => {
                              if (note.readAt !== null) return;
                              void fetch(`/api/admin/notifications/${note.id}/read`, {
                                method: 'POST',
                                headers: { 'x-csrf-token': csrf },
                              })
                                .then((res) => {
                                  if (!res.ok) return;
                                  setUnreadTotal((current) => Math.max(0, current - 1));
                                  setNotes((current) =>
                                    current.map((row) =>
                                      row.id === note.id ? { ...row, readAt: new Date().toISOString() } : row,
                                    ),
                                  );
                                })
                                .catch(() => undefined);
                            }}
                          >
                            Listo
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <nav className={`${styles.filters} ${styles.pager}`} aria-label="Páginas de pedidos">
              <button
                type="button"
                className={styles.filter}
                data-testid="admin-page-newer"
                disabled={pages.length <= 1}
                onClick={() => {
                  setPages((current) => (current.length > 1 ? current.slice(0, -1) : current));
                  setPhase('loading');
                }}
              >
                Más nuevos
              </button>
              <span data-testid="admin-page-number" className={styles.muted} aria-live="polite">
                Página {pages.length}
              </span>
              <button
                type="button"
                className={styles.filter}
                data-testid="admin-page-older"
                disabled={next === null}
                onClick={() => {
                  if (next === null) return;
                  setPages((current) => [...current, next]);
                  setPhase('loading');
                }}
              >
                Más viejos
              </button>
            </nav>
          </div>
        </>
      )}
    </main>
  );
}
