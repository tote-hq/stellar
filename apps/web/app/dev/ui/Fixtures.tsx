'use client';

import type { AuthState } from '@pollar/core';
import { LoginModalTemplate } from '@pollar/react';
import '@pollar/react/styles.css';
import { useState } from 'react';

import { TurnProgressLine, UserBubble } from '../../../components/Chat';
import { CheckoutModal } from '../../../components/CheckoutModal';
import { CotoRealModal } from '../../../components/CotoRealModal';
import { FaucetConfirm } from '../../../components/FaucetConfirm';
import { PollarSpanish } from '../../../components/PollarSpanish';
import { ReceiveModal } from '../../../components/ReceiveModal';
import type { ChatState } from '../../../lib/chat-state';
import { CAP_UNITS } from '../../../lib/faucet-policy';

/**
 * The fixtures that need event handlers. A server component cannot hand a
 * function to a client one, which is what made this page a 500.
 */

const noop = () => {};

const DELIVERED = { kind: 'user' as const, id: 'd1', text: 'galletas de avena para 4' };

/** The bug this scheme exists for: the supermarket and the postal code, lost. */
const FAILED_LOGIN = {
  kind: 'user' as const,
  id: 'd2',
  text: 'jumbo 1430',
  failed: { reason: 'login' as const, message: 'Para seguir, iniciá sesión.' },
};

/** Failed, but the user typed something after it — the mark stays, the button goes. */
const FAILED_OLD = {
  kind: 'user' as const,
  id: 'd3',
  text: 'sumale dos docenas de huevos',
  failed: { reason: 'network' as const, message: 'Se cortó la conexión antes de terminar. Probá de nuevo.' },
};

/** The server had it, and the answer never came: "se cortó", not "no se envió". */
const DROPPED = {
  kind: 'user' as const,
  id: 'd4',
  text: 'CP 1414, Día',
  failed: { reason: 'dropped' as const, message: 'Se cortó la conexión antes de terminar. Probá de nuevo.' },
};

const SEARCHING: ChatState = {
  streaming: true,
  progress: { stage: 'thinking', hop: 1, writing: false },
  blocks: [
    { kind: 'user', id: 'p1', text: 'CP 1414, Día' },
    { kind: 'say', id: 'p2', text: '', thinking: '', tools: [{ id: 't1', name: 'search_products' }] },
  ],
};

/**
 * A basket for the checkout dialog. Unlike the payment modal it needs no
 * wallet — the shopper pays the súper themselves — so it can be opened here,
 * which is the only cheap way to look at the frame and the deposit step
 * without driving a whole conversation against a live supermarket.
 */
const CHECKOUT_CART = {
  retailer: 'dia',
  cartId: 'f0e1d2c3b4a5968778695a4b3c2d1e0f',
  lines: [
    { index: 0, skuId: '1', sellerId: '1', name: 'Leche descremada 1L', quantity: 2, available: true,
      unitPrice: { centavos: 157500, display: '$1.575,00' },
      lineTotal: { centavos: 315000, display: '$3.150,00' } },
    { index: 1, skuId: '2', sellerId: '1', name: 'Galletitas de avena 250g', quantity: 1, available: true,
      unitPrice: { centavos: 300000, display: '$3.000,00' },
      lineTotal: { centavos: 300000, display: '$3.000,00' } },
  ],
  total: { centavos: 615000, display: '$6.150,00' },
  messages: [],
};

/**
 * A real mainnet address, so the QR encodes the length it will actually have —
 * 56 base32 characters is what decides the code's version, and a placeholder
 * half that long would draw a smaller one than any shopper ever sees. This is
 * the deposit account from deployments.json, which is public.
 */
const DEMO_ADDRESS = 'GDVSFA5SYQ2K7PUQ5JXKYL4XHHHM2A7T3ZTPXYQWFZGDIZ3ZHFHMNEZK';

const IDLE: AuthState = { step: 'idle' } as AuthState;
const CODE: AuthState = { step: 'entering_code' } as AuthState;

export function Fixtures() {
  const [faucet, setFaucet] = useState<'empty' | 'full' | null>(null);
  const [checkout, setCheckout] = useState(false);
  const [coto, setCoto] = useState<'city' | 'no-city' | null>(null);
  const [receive, setReceive] = useState<'ok' | 'needed' | null>(null);

  return (
    <>
      {/* Reaching an undelivered message for real costs the free guest turns
          and a logged-out browser, so the states live here instead. */}
      <UserBubble block={DELIVERED} canRetry={false} onRetry={noop} />
      <UserBubble block={FAILED_LOGIN} canRetry onRetry={noop} />
      <UserBubble block={FAILED_OLD} canRetry={false} onRetry={noop} />
      <UserBubble block={DROPPED} canRetry onRetry={noop} />
      <p className="bubble is-error" role="alert">
        Se cortó la respuesta. Probá de nuevo.
      </p>

      {/* Static: the real composer is sticky, and here it would slide over
          the fixtures below it. */}
      <form
        className="composer"
        style={{ position: 'static' }}
        data-testid="fixture-progress"
        onSubmit={(e) => e.preventDefault()}
      >
        <textarea className="composer-input" placeholder="¿Qué necesitás del súper y para cuántos?" rows={2} disabled />
        <button type="button" className="btn btn-ghost">
          Parar
        </button>
        <TurnProgressLine state={SEARCHING} />
      </form>

      <div className="cart-actions">
        <button type="button" className="btn btn-sm" data-testid="fixture-faucet" onClick={() => setFaucet('empty')}>
          Cargar USDC (saldo 0)
        </button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setFaucet('full')}>
          Cargar USDC (saldo 1000)
        </button>
      </div>
      {faucet ? (
        <FaucetConfirm
          balanceUnits={faucet === 'empty' ? 0n : CAP_UNITS}
          onClose={() => setFaucet(null)}
          onConfirm={() => setFaucet(null)}
        />
      ) : null}

      {/* Presentational, so it needs no session — which is the only reason the
          QR is cheap to look at. Both states, because the one-time step
          changes which button is the primary one and which gets focus. */}
      <div className="cart-actions">
        <button type="button" className="btn btn-sm" data-testid="fixture-receive" onClick={() => setReceive('ok')}>
          Cargar dólares
        </button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setReceive('needed')}>
          Cargar dólares (sin habilitar)
        </button>
      </div>
      {receive ? (
        <ReceiveModal
          address={DEMO_ADDRESS}
          trustline={receive}
          enabling={false}
          enableError={null}
          onEnable={noop}
          onClose={() => setReceive(null)}
        />
      ) : null}

      <button
        type="button"
        className="btn"
        data-testid="fixture-open-checkout"
        onClick={() => setCheckout(true)}
      >
        Abrir el checkout
      </button>
      {checkout ? (
        <CheckoutModal
          cart={CHECKOUT_CART}
          handoffUrl="https://diaonline.supermercadosdia.com.ar/checkout/?orderFormId=f0e1d2c3b4a5968778695a4b3c2d1e0f"
          onClose={() => setCheckout(false)}
          onPaid={() => setCheckout(false)}
        />
      ) : null}

      {/* No wallet here, so it opens on the form. A quote needs the route mocked. */}
      <div className="cart-actions">
        <button type="button" className="btn btn-sm" data-testid="fixture-coto-pay" onClick={() => setCoto('city')}>
          Pagar en Coto
        </button>
        <button type="button" className="btn btn-sm btn-ghost" data-testid="fixture-coto-pay-no-city" onClick={() => setCoto('no-city')}>
          Pagar en Coto (sin ciudad)
        </button>
      </div>
      {coto ? (
        <CotoRealModal
          cart={CHECKOUT_CART}
          sessionId="11111111-1111-4111-8111-111111111111"
          postalCode="1414"
          city={coto === 'city' ? 'Ciudad de Buenos Aires' : undefined}
          onClose={() => setCoto(null)}
        />
      ) : null}

      {/* Pollar's own template, so the translation runs against the real
          markup rather than a copy of it. */}
      <PollarSpanish />
      {/* `isolation` caps this block's stacking context at the flow. Pollar's
          own stylesheet puts its overlay near the top of the z-axis, which is
          right when it is a login modal and wrong when it is a picture of one
          on a fixtures page — it was painting over any dialog opened above it,
          which is most of what this page is for. */}
      <div
        data-testid="fixture-pollar"
        style={{ display: 'flex', gap: 16, flexWrap: 'wrap', position: 'relative', zIndex: 0, isolation: 'isolate' }}
      >
        {[IDLE, CODE].map((authState) => (
          <div key={authState.step} className="pollar-overlay" style={{ position: 'static', inset: 'auto' }}>
            <LoginModalTemplate
              theme="light"
              accentColor="#f4b942"
              logoUrl="/brand/mascot-idle.png"
              emailEnabled
              embeddedWallets={false}
              providers={{ google: true, discord: false, x: false, github: false, apple: false }}
              walletAdapters={[]}
              appName="Changuito"
              email="vos@ejemplo.com"
              authState={authState}
              onBack={noop}
              onCancel={noop}
              onRetry={noop}
            />
          </div>
        ))}
      </div>
    </>
  );
}
