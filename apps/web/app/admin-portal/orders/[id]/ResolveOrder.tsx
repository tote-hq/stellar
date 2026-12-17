'use client';

import { useEffect, useState } from 'react';

import { cleanOrderNumber } from '../../../../lib/admin/manual-finish.ts';
import { RESOLVE_CONFIRM, resolveNote, type ResolveChoice } from '../../../../lib/admin/resolve-copy.ts';

type Escrow = 'open' | 'settled' | 'refunded' | null;

const FIELD = {
  minHeight: 44, padding: '0 8px', font: 'inherit', background: '#ffffff', color: '#2a1a14', border: '1px solid #44403c', borderRadius: 8,
} as const;

/** Close an order held as unknown. It moves money, so every choice takes a second press that says what it does. */
export function ResolveOrder({ id, csrf }: { id: string; csrf: string }) {
  const [escrow, setEscrow] = useState<Escrow>(null);
  const [number, setNumber] = useState('');
  const [choice, setChoice] = useState<ResolveChoice | null>(null);
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<{ text: string; done: boolean } | null>(null);
  const done = note?.done === true;

  useEffect(() => {
    if (done) return;
    let gone = false;
    const load = () => {
      void fetch(`/api/admin/orders/${id}/resolve`, { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : null))
        .then((body: { escrow?: Escrow } | null) => {
          if (!gone && body) setEscrow(body.escrow ?? null);
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 10_000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [id, done]);

  function choose(next: ResolveChoice) {
    if (next === 'placed' && !cleanOrderNumber(number)) {
      setNote({ text: 'Escribí el número de pedido de Coto: solo números, 5 como mínimo.', done: false });
      return;
    }
    setNote(null);
    setChoice(next);
  }

  function send() {
    if (!choice) return;
    setSending(true);
    void fetch(`/api/admin/orders/${id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify(choice === 'placed' ? { outcome: choice, orderNumber: cleanOrderNumber(number) } : { outcome: choice }),
    })
      .then((res) => res.json())
      .then((body: { result?: unknown }) => setNote(resolveNote(body.result)))
      .catch(() => setNote(resolveNote(null)))
      .finally(() => {
        setSending(false);
        setChoice(null);
      });
  }

  if (!escrow && !note) return null;
  return (
    <section className="admin-control-plate" aria-label="Resolver el pedido" data-testid="admin-resolve">
      {done || !escrow ? null : (
        <>
          <h2 style={{ fontSize: '1.1rem', margin: '0 0 8px' }}>No se sabe si la compra se hizo</h2>
          {choice ? (
            <>
              {choice === 'placed' ? <p className="admin-control-note">Número de pedido: {cleanOrderNumber(number)}</p> : null}
              <p className="admin-control-note" role="alert">{RESOLVE_CONFIRM[choice].text}</p>
              <div className="admin-control-actions">
                <button type="button" data-testid="admin-resolve-confirm" disabled={sending} onClick={send}>
                  {sending ? 'Enviando…' : RESOLVE_CONFIRM[choice].button}
                </button>
                <button type="button" disabled={sending} onClick={() => setChoice(null)}>
                  Volver
                </button>
              </div>
            </>
          ) : escrow === 'open' ? (
            <>
              <p className="admin-control-note">
                Buscá el pedido en “Mis pedidos” de la cuenta de Coto. El depósito del cliente sigue retenido hasta que elijas.
              </p>
              <form
                className="admin-control-actions"
                onSubmit={(event) => {
                  event.preventDefault();
                  choose('placed');
                }}
              >
                <label htmlFor="admin-resolve-number" style={{ flexBasis: '100%' }}>
                  Número del pedido que encontraste
                </label>
                <input
                  id="admin-resolve-number"
                  inputMode="numeric"
                  autoComplete="off"
                  value={number}
                  onChange={(event) => setNumber(event.target.value)}
                  aria-describedby="admin-resolve-note"
                  style={FIELD}
                />
                <button type="submit">La compra existe</button>
              </form>
              <div className="admin-control-actions" style={{ marginTop: 12 }}>
                <button type="button" onClick={() => choose('not_placed')}>
                  No hubo compra
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="admin-control-note">
                {escrow === 'refunded' ? 'El depósito ya volvió al cliente.' : 'El depósito ya está cobrado.'} Falta cerrar el pedido y liberar la cuenta.
              </p>
              <div className="admin-control-actions">
                <button type="button" onClick={() => choose('closed')}>
                  Cerrar el pedido
                </button>
              </div>
            </>
          )}
        </>
      )}
      <p id="admin-resolve-note" role="status" data-testid="admin-resolve-note" style={{ margin: '8px 0 0' }}>
        {note?.text}
      </p>
    </section>
  );
}
