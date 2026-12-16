'use client';

import { useEffect, useRef, useState } from 'react';

import type { Cart } from '@changuito/mcp/types';

import { canonicalCity } from '../lib/agent/early-ask.ts';
import { challengeScreen } from '../lib/checkout/challenge-screen.ts';
import { COTO_REAL_KIND } from '../lib/checkout/coto-real.ts';
import { CheckoutModeScreen } from './CheckoutModal';
import { OpenConfirmationPending, submitOpen } from '../lib/checkout/open-submission.ts';
import { fetchAs } from '../lib/fetch-as.ts';
import type { Lang } from '../lib/lang.ts';
import { useLang } from './LangProvider';
import { useWallet } from '../lib/use-wallet.ts';
import { captureCheckoutStep, replayHeaders } from '../lib/posthog.ts';

/**
 * Real Coto checkout. The lock opens testnet escrow, then a sandbox job.
 * No iframe, no card number, no Día login, no viewer link.
 */
export function CotoRealModal({
  cart,
  sessionId,
  postalCode,
  city: cityProp,
  onClose,
  resumeOnly = false,
}: {
  cart: Cart;
  sessionId: string;
  postalCode?: string;
  city?: string;
  onClose: () => void;
  /** Resume the open order only. Never quote, lock, or show the address form. */
  resumeOnly?: boolean;
}) {
  const lang = useLang();
  const wallet = useWallet();
  const copy = modalCopy(lang);
  const [postal, setPostal] = useState(postalCode ?? '');
  const [city, setCity] = useState(cityProp ?? '');
  const [fulfillment, setFulfillment] = useState<'home' | 'pickup'>('home');
  const [street, setStreet] = useState('');
  const [number, setNumber] = useState('');
  const [complement, setComplement] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [quote, setQuote] = useState<QuoteView | null>(null);
  const quoteEpoch = useRef(0);
  const dropQuote = () => {
    quoteEpoch.current += 1;
    setQuote(null);
    setBusy(false);
  };
  const [note, setNote] = useState<string | null>(null);
  const [live, setLive] = useState<StatusView | null>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<StatusView['prompt']>(null);
  const [promptAnswer, setPromptAnswer] = useState('');
  const answering = useRef(false);
  // pending: header only. open: the locked order's question. fresh: a new checkout.
  // closed: resume-only, and the order is no longer open.
  const [resume, setResume] = useState<'pending' | 'open' | 'fresh' | 'closed'>('pending');
  const stepName = live?.stage ?? (orderId ? 'locked' : quote ? 'review' : 'cart');
  const stepOrder = orderId ?? quote?.orderId ?? null;
  useEffect(() => {
    captureCheckoutStep(`coto_${stepName}`, stepOrder);
  }, [stepName, stepOrder]);

  useEffect(() => {
    const missed = resumeOnly ? 'closed' : 'fresh';
    if (!wallet.address) {
      setResume(missed);
      return;
    }
    let stop = false;
    const pull = async () => {
      try {
        const res = await fetchAs(
          { address: wallet.address, sign: wallet.accessToken },
          '/api/checkout/coto-real/resume',
        );
        const body = (await res.json()) as { orderId?: string | null; fulfillment?: string };
        if (stop) return;
        if (res.ok && body.orderId) {
          setOrderId(body.orderId);
          setFulfillment(body.fulfillment === 'pickup' ? 'pickup' : 'home');
          setResume('open');
          return;
        }
        setResume(missed);
      } catch {
        if (!stop) setResume(missed);
      }
    };
    void pull();
    return () => {
      stop = true;
    };
  }, [resumeOnly, wallet.accessToken, wallet.address]);

  useEffect(() => {
    if (!orderId || !wallet.address) return;
    let stop = false;
    const pull = async () => {
      try {
        const res = await fetchAs(
          { address: wallet.address, sign: wallet.accessToken },
          `/api/checkout/status?orderId=${orderId}`,
        );
        const body = (await res.json()) as StatusView;
        if (stop || !res.ok) return;
        setLive(body);
        if (body.note) setNote(body.note);
        setPrompt(body.prompt ?? null);
        if (body.error) {
          setError(body.error);
          setErrorCode(null);
        }
        if (body.stage === 'done') {
          const done = modalCopy(lang).done(body.storeOrderId ?? '');
          setNote(done);
          setError(null);
          setErrorCode(null);
        }
        if (body.stage === 'refunded') setNote(null);
      } catch {
        if (!stop) {
          setError(modalCopy(lang).failed);
          setErrorCode(null);
        }
      }
    };
    void pull();
    const timer = setInterval(() => void pull(), 3000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [lang, orderId, wallet.accessToken, wallet.address]);

  async function sendAnswer() {
    const answer = promptAnswer.trim();
    if (!orderId || !answer || answering.current) return;
    answering.current = true;
    setError(null);
    setErrorCode(null);
    let saved = false;
    try {
      const res = await fetchAs({ address: wallet.address, sign: wallet.accessToken }, '/api/checkout/prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orderId, answer }),
      });
      saved = res.ok;
    } catch {
      saved = false;
    }
    answering.current = false;
    // An answer that was not saved keeps the question and says so.
    if (!saved) {
      setError(copy.answerFailed);
      return;
    }
    setPrompt(null);
    setPromptAnswer('');
  }

  async function usePostal() {
    const mine = ++quoteEpoch.current;
    setQuote(null);
    setBusy(true);
    setError(null);
    setErrorCode(null);
    try {
      const res = await fetch('/api/checkout/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...replayHeaders() },
        body: JSON.stringify({
          cart,
          checkoutKind: COTO_REAL_KIND,
          postalCode: postal,
          city: canonicalCity(city),
          fulfillment,
          street,
          number,
          complement,
          sessionId,
        }),
      });
      const body = (await res.json()) as QuoteView & { error?: string; code?: string };
      if (mine !== quoteEpoch.current) return;
      if (!res.ok) {
        setQuote(null);
        setError(body.error ?? copy.failed);
        setErrorCode(typeof body.code === 'string' ? body.code : null);
        return;
      }
      setQuote(body);
    } catch {
      if (mine !== quoteEpoch.current) return;
      setQuote(null);
      setError(copy.failed);
      setErrorCode(null);
    } finally {
      if (mine === quoteEpoch.current) setBusy(false);
    }
  }

  async function lock() {
    if (!quote?.orderId || !wallet.address) {
      setError(copy.signIn);
      setErrorCode(null);
      return;
    }
    setBusy(true);
    setError(null);
    setErrorCode(null);
    let escrowOpen = false;
    try {
      const tx = await wallet.openEscrow({
        orderId: quote.orderId,
        amount: quote.amount,
        basketHash: quote.basketHash,
        timeoutSecs: quote.timeoutSecs,
      });
      const opened = await submitOpen(
        (url, init) => fetchAs({ address: wallet.address, sign: wallet.accessToken }, url, init),
        { orderId: quote.orderId, tx },
        copy.failed,
      );
      escrowOpen = true;
      setOrderId(quote.orderId);
      const res = await fetchAs({ address: wallet.address, sign: wallet.accessToken }, '/api/checkout/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...replayHeaders() },
        body: JSON.stringify({ orderId: quote.orderId, openSig: opened.openSig }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string; note?: string | null } | null;
      if (!body || !res.ok || body.error === 'No pudimos arrancar la compra.') {
        setLive({ stage: 'refunded' });
        return;
      }
      setLive(body as StatusView);
      setNote(body.note ?? copy.working);
    } catch (err) {
      if (escrowOpen) {
        setLive({ stage: 'refunded' });
        return;
      }
      setError(err instanceof OpenConfirmationPending ? copy.pending : err instanceof Error && err.message ? err.message : copy.failed);
      setErrorCode(null);
    } finally {
      setBusy(false);
    }
  }

  const liveScreen = live
    ? challengeScreen({
      stage: live.stage,
      phase: live.phase,
      payment: live.payment,
      fulfillmentMode: live.fulfillmentMode ?? 'operator',
      queuePosition: live.queuePosition,
      challenge: live.challenge,
      chargedTotalCentavos: live.chargedTotalCentavos,
      approvedCentavos: live.approvedCentavos,
      code: live.code,
      error: live.error,
      storeOrderId: live.storeOrderId,
    })
    : null;

  const alert = error && errorCode === 'home_minimum' ? (
    <p role="alert" data-testid="checkout-home-minimum">
      {error}
    </p>
  ) : error ? (
    <p role="alert" data-testid="coto-real-error">
      {error}
    </p>
  ) : null;

  // Outside the scrolling body, so the amount, the button and an error stay
  // on screen whatever the form or the quote grows to.
  const payFoot =
    resume === 'fresh' && !orderId ? (
      <footer className="modal-pay-foot" data-testid="coto-real-foot">
        {alert}
        {quote ? (
          <p className="modal-pay-total">
            <span>{copy.lock}</span>
            <strong>{quote.amountDisplay}</strong>
          </p>
        ) : alert ? null : (
          <p className="modal-pay-hint">{copy.quoteFirst}</p>
        )}
        <button
          type="button"
          className="btn btn-pay"
          data-testid="coto-real-lock"
          style={{ minHeight: 44 }}
          disabled={
            busy ||
            orderId !== null ||
            !quote?.orderId ||
            !city.trim() ||
            (fulfillment === 'home' &&
              (!street.trim() || !number.trim() || (quote?.cotoTicketCentavos ?? 0) < (quote?.homeMinimumCentavos ?? 3_000_000)))
          }
          onClick={() => void lock()}
        >
          {quote ? copy.lockCta(quote.amountDisplay) : copy.lockCta('')}
        </button>
      </footer>
    ) : null;

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="modal modal-pay"
        role="dialog"
        aria-modal="true"
        aria-labelledby="coto-real-title"
        data-testid="coto-real-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <h2 id="coto-real-title">{copy.title}</h2>
          <button type="button" className="modal-x" onClick={onClose} aria-label={copy.close}>
            ×
          </button>
        </header>
        <div className="modal-pay-body">
        {resume === 'fresh' && !orderId ? (
          <>
            <CheckoutModeScreen screen={{ id: 'op_pay' }} lang={lang} />
            <details className="modal-pay-more">
              <summary>{copy.how}</summary>
              <p>{copy.disclosure}</p>
            </details>
          </>
        ) : (
          <p>{copy.disclosure}</p>
        )}
        <p>{copy.never}</p>
        {resume === 'fresh' && !orderId ? (
          <>
        <fieldset data-testid="checkout-fulfillment">
          <legend>{copy.mode}</legend>
          <label>
            <input
              type="radio"
              name="fulfillment"
              value="home"
              data-testid="checkout-fulfillment-home"
              disabled={busy}
              checked={fulfillment === 'home'}
              onChange={() => {
                setFulfillment('home');
                dropQuote();
              }}
            />
            {copy.home}
          </label>
          <label>
            <input
              type="radio"
              name="fulfillment"
              value="pickup"
              data-testid="checkout-fulfillment-pickup"
              disabled={busy}
              checked={fulfillment === 'pickup'}
              onChange={() => {
                setFulfillment('pickup');
                dropQuote();
              }}
            />
            {copy.pickup}
          </label>
        </fieldset>
        <div className="modal-pay-fields">
          {fulfillment === 'home' ? (
            <div className="modal-pay-address" data-testid="checkout-address">
              <div className="modal-pay-field is-wide">
                <label htmlFor="coto-real-street">{copy.street}</label>
                <input id="coto-real-street" value={street} disabled={busy} onChange={(event) => { setStreet(event.target.value); dropQuote(); }} autoComplete="address-line1" />
              </div>
              <div className="modal-pay-field">
                <label htmlFor="coto-real-number">{copy.number}</label>
                <input id="coto-real-number" value={number} disabled={busy} onChange={(event) => { setNumber(event.target.value); dropQuote(); }} />
              </div>
              <div className="modal-pay-field">
                <label htmlFor="coto-real-complement">{copy.complement}</label>
                <input id="coto-real-complement" value={complement} disabled={busy} onChange={(event) => { setComplement(event.target.value); dropQuote(); }} />
              </div>
            </div>
          ) : null}
          {fulfillment === 'home' || !cityProp?.trim() ? (
            <div className="modal-pay-field">
              <label htmlFor="coto-real-city">{copy.city}</label>
              <input id="coto-real-city" value={city} disabled={busy} onChange={(event) => { setCity(event.target.value); dropQuote(); }} autoComplete="address-level2" />
            </div>
          ) : null}
          <div className="modal-pay-field">
            <label htmlFor="coto-real-postal">{copy.postal}</label>
            <input id="coto-real-postal" value={postal} disabled={busy} onChange={(event) => { setPostal(event.target.value); dropQuote(); }} data-testid="coto-real-postal" autoComplete="postal-code" inputMode="text" />
          </div>
        </div>
        <button
          type="button"
          className="btn"
          data-testid="coto-real-use-postal"
          style={{ minHeight: 44 }}
          disabled={busy || postal.trim().length === 0}
          onClick={() => void usePostal()}
        >
          {copy.usePostal}
        </button>
        {quote ? (
          <details className="modal-pay-more">
            <summary>
              {copy.cotoTotal} {peso(quote.cotoTicketCentavos)} · {copy.detail}
            </summary>
            <ul data-testid="coto-real-lines">
              <li>
                {copy.cotoTotal} {peso(quote.cotoTicketCentavos)}
              </li>
              <li>
                {copy.diaTotal} {peso(quote.diaMatchedCentavos)}
              </li>
              <li>
                {copy.gap} {peso(quote.gapCentavos)}
              </li>
              <li>
                {copy.fee} {peso(quote.feeCentavos)}
              </li>
              <li>
                {copy.lock} {quote.amountDisplay}
              </li>
              <li data-testid="checkout-shipping-provision">
                {copy.provision} {peso(quote.shippingProvisionCentavos ?? (fulfillment === 'home' ? 400000 : 0))}
                <span> {copy.provisionHelp}</span>
              </li>
            </ul>
          </details>
        ) : null}
          </>
        ) : null}
        {resume === 'closed' ? (
          <>
            <p data-testid="coto-real-closed">{copy.resumeGone}</p>
            <button type="button" className="btn" style={{ minHeight: 44 }} onClick={onClose}>
              {copy.close}
            </button>
          </>
        ) : null}
        {orderId && liveScreen && liveScreen.id !== 'op_pay' ? (
          <CheckoutModeScreen
            screen={liveScreen}
            lang={lang}
            prompt={liveScreen.id === 'question' ? prompt ?? undefined : undefined}
            answer={promptAnswer}
            onAnswer={setPromptAnswer}
            onSubmit={() => void sendAnswer()}
          />
        ) : null}
        {prompt ? (
          liveScreen?.id === 'question' ? null : (
          prompt.fieldRef === 'pickup_branch' && !(prompt.options && prompt.options.length > 0) ? null : (
          <form
            data-testid="checkout-prompt"
            onSubmit={(event) => {
              event.preventDefault();
              void sendAnswer();
            }}
          >
            <p>{prompt.label}</p>
            {prompt.options && prompt.options.length > 0 ? (
              prompt.options.map((option) => (
                <label key={option.value}>
                  <input
                    type="radio"
                    name="prompt"
                    value={option.value}
                    data-testid="checkout-prompt-input"
                    onChange={() => setPromptAnswer(option.value)}
                  />
                  {option.label}
                  {option.suggested ? ' · sugerida' : ''}
                </label>
              ))
            ) : prompt.fieldRef === 'pickup_branch' ? null : (
              <input
                data-testid="checkout-prompt-input"
                value={promptAnswer}
                onChange={(event) => setPromptAnswer(event.target.value)}
                style={{ minHeight: 44 }}
              />
            )}
            <button type="submit" data-testid="checkout-prompt-submit" style={{ minHeight: 44, minWidth: 44 }}>
              Enviar
            </button>
          </form>
          )
          )
        ) : null}
        {note ? (
          <p data-testid="coto-real-status">{note}</p>
        ) : null}
        {payFoot ? null : alert}
        </div>
        {payFoot}
      </div>
    </div>
  );
}

interface QuoteView {
  orderId: string;
  amount: string;
  basketHash: string;
  timeoutSecs: number;
  cotoTicketCentavos: number;
  diaMatchedCentavos: number;
  gapCentavos: number;
  feeCentavos: number;
  shippingProvisionCentavos?: number;
  homeMinimumCentavos?: number;
  amountDisplay: string;
}

interface StatusView {
  stage?: string;
  phase?: string | null;
  payment?: string | null;
  note?: string | null;
  error?: string | null;
  storeOrderId?: string | null;
  fulfillmentMode?: 'operator';
  queuePosition?: number;
  chargedTotalCentavos?: number;
  approvedCentavos?: number;
  code?: string;
  challenge?: {
    kind?: string;
    audience?: string;
    label?: string;
    storeCentavos?: number;
    approvedCentavos?: number;
  } | null;
  prompt?: {
    label: string;
    fieldRef?: string | null;
    options?: { label: string; value: string; suggested?: boolean }[] | null;
  } | null;
}

function peso(centavos: number): string {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(centavos / 100);
}

function modalCopy(lang: Lang) {
  if (lang === 'en') {
    return {
      title: 'Pay at Coto',
      disclosure:
        'You pay Changuito in testnet USDC for the Coto total plus the fee. Coto is charged on the operating card. You do not open the supermarket.',
      never: 'Changuito never asks for your password or your card.',
      how: 'How the payment works',
      detail: 'price details',
      quoteFirst: 'Confirm your postal code to see how much you pay.',
      mode: 'How do you want it?',
      home: 'Home delivery',
      pickup: 'Store pickup',
      street: 'Street',
      number: 'Number',
      complement: 'Floor / apartment',
      city: 'City',
      provision: 'Shipping (average)',
      provisionHelp: 'An average reserved for shipping. Not this trip’s tariff.',
      postal: 'Postal code',
      usePostal: 'Use this postal code',
      cotoTotal: 'Coto total',
      diaTotal: 'Matching Día subtotal',
      gap: 'Difference',
      fee: 'Fee 20%',
      lock: 'You pay (testnet USDC)',
      lockCta: (amount: string) => (amount ? `Pay ${amount} and prepare the order` : 'Pay with USDC and prepare the order'),
      close: 'Close',
      failed: 'We could not quote that basket.',
      answerFailed: 'We could not save your answer. Try again.',
      signIn: 'Sign in to pay.',
      pending: 'We received the wallet approval and we are still confirming the payment.',
      working: 'We are placing the Coto order.',
      done: (id: string) => (id ? `Coto order ${id} is placed.` : 'The Coto order is placed.'),
      resumeGone: 'This order is no longer open. Start a new chat to order something else.',
    };
  }
  return {
    title: 'Pagar en Coto',
    disclosure:
      'Pagás a Changuito en USDC de testnet el total de Coto más la comisión. Coto se cobra con la tarjeta operativa. No abrís el súper.',
    never: 'Changuito nunca te pide la clave ni la tarjeta.',
    how: 'Cómo funciona el pago',
    detail: 'detalle del precio',
    quoteFirst: 'Confirmá tu código postal para ver cuánto pagás.',
    mode: '¿Cómo lo querés?',
    home: 'Envío a domicilio',
    pickup: 'Retiro en tienda',
    street: 'Calle',
    number: 'Número',
    complement: 'Piso / depto',
    city: 'Ciudad',
    provision: 'Envío (promedio)',
    provisionHelp: 'Es un promedio para reservar el envío. No es la tarifa de esta corrida.',
    postal: 'Código postal',
    usePostal: 'Usar este código postal',
    cotoTotal: 'Total Coto',
    diaTotal: 'Total Día (líneas que matchean)',
    gap: 'Diferencia',
    fee: 'Comisión 20%',
    lock: 'Pagás (USDC testnet)',
    lockCta: (amount: string) => (amount ? `Pagar ${amount} y preparar el pedido` : 'Pagar con USDC y preparar el pedido'),
    close: 'Cerrar',
    failed: 'No pudimos cotizar ese changuito.',
    answerFailed: 'No pudimos guardar tu respuesta. Probá de nuevo.',
    signIn: 'Iniciá sesión para pagar.',
    pending: 'Recibimos la aprobación de tu billetera y todavía estamos confirmando el pago.',
    working: 'Estamos haciendo el pedido en Coto.',
    done: (id: string) => (id ? `Pedido de Coto ${id} listo.` : 'El pedido de Coto quedó listo.'),
    resumeGone: 'Este pedido ya no está abierto. Empezá un chat nuevo para pedir otra cosa.',
  };
}
