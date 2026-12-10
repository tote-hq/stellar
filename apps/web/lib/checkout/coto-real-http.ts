/**
 * The quote branch for checkoutKind coto_real_v1.
 * It stores the lock the escrow will open. It does not call the demo quote.
 */
import { arsToUsdCents } from '@changuito/mcp/fx';
import { cotoPricer, priceCotoCart } from '@changuito/mcp/compare';
import type { Cart } from '@changuito/mcp/types';

import { turnStore, type TurnStore } from '../agent/turn-store.ts';
import { contractIds } from '../contract-ids.ts';
import { DEFAULT_NETWORK } from '../deployments.ts';
import { basketHash, newOrderId, toHex } from '../order.ts';
import { centsToUnits } from '../stellar.ts';
import { checkoutConfig, getConfig } from '../config.ts';
import { fulfillmentFor, operatorAvailable } from './mode.ts';
import { hydrateReported, orderFitsCaps } from './operator-pool.ts';
import { fetchOperatorAccountIds } from './sandbox.ts';
import { instanceUrls } from './sandbox-instances.ts';
import { checkoutStore } from './store.ts';
import { quoteRate } from './rate.ts';
import { admitCotoRequest } from './coto-admit.ts';
import {
  COTO_REAL_KIND,
  MISSING_CITY_COPY,
  normalizePostal,
  quoteBuyerError,
  quoteFromPriced,
  type Fulfillment,
  type PricedLine,
} from './coto-real.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCKED = 'Ese súper no se puede pagar desde acá.';

/** Floor: thirty minutes for the operator, thirty for the pay margin, and time to shop. */
export const COTO_OPERATOR_TIMEOUT_SECS = 2 * 3600;

/**
 * How long a coto_real_v1 quote locks. The configured wait plus 90 minutes
 * (pay margin and shopping), and never under two hours.
 */
export function cotoOperatorTimeoutSecs(minutes: number): number {
  return Math.max(COTO_OPERATOR_TIMEOUT_SECS, minutes * 60 + 90 * 60);
}

type TurnReader = TurnStore['get'];
let readTurn: TurnReader = (sessionId) => turnStore().get(sessionId);

/** Tests pass a memory reader so a quote check never touches Redis. */
export function __setCotoRealTurnReaderForTests(reader: TurnReader | null): void {
  readTurn = reader ?? ((sessionId) => turnStore().get(sessionId));
}

export async function postCotoRealQuote(
  address: string,
  cart: Cart,
  body: {
    postalCode?: unknown;
    location?: unknown;
    sessionId?: unknown;
    payRetailer?: unknown;
    acceptedAlternatives?: unknown;
    checkoutPath?: unknown;
    fulfillment?: unknown;
    city?: unknown;
    street?: unknown;
    number?: unknown;
    complement?: unknown;
  },
): Promise<Response> {
  if (body.payRetailer !== undefined || body.acceptedAlternatives !== undefined || body.checkoutPath !== undefined) {
    return Response.json({ error: BLOCKED }, { status: 400 });
  }
  const row = checkoutConfig(await getConfig(), process.env);
  if (instanceUrls().length > 0) {
    try {
      await hydrateReported(await fetchOperatorAccountIds());
    } catch (err) {
      console.error('[checkout] accounts', err instanceof Error ? err.name : 'fetch');
    }
  }
  const decided = fulfillmentFor('coto', { row, manualAvailable: true, operatorAvailable });
  if (decided.mode !== 'operator') {
    if (decided.reason) console.warn('[checkout] fulfillment', 'coto', decided.reason);
    return Response.json({ error: BLOCKED }, { status: 400 });
  }
  if (!(await admitCotoRequest(address))) {
    return Response.json({ error: BLOCKED }, { status: 400 });
  }

  const sessionId = typeof body.sessionId === 'string' && UUID.test(body.sessionId) ? body.sessionId : '';
  const turn = sessionId ? await readTurn(sessionId) : undefined;
  // No Día snapshot is an empty comparison: no pairs, a 0 gap, a 0 fee.
  const snapshot = turn?.cache.cotoRealDia;
  const buyerError = quoteBuyerError(snapshot, address);
  if (buyerError) return Response.json({ error: buyerError }, { status: 400 });

  const edited = typeof body.postalCode === 'string' ? body.postalCode : undefined;
  const chatPostal =
    body.location && typeof body.location === 'object' && typeof (body.location as { postalCode?: unknown }).postalCode === 'string'
      ? (body.location as { postalCode: string }).postalCode
      : undefined;
  const rawPostal = edited ?? chatPostal;
  if (!rawPostal) {
    console.warn('coto-pay gate=postal');
    return Response.json(
      { error: 'Falta tu código postal. Contale al chat dónde estás y volvé a intentar.' },
      { status: 400 },
    );
  }
  const postalCode = normalizePostal(rawPostal);
  if (!postalCode) {
    console.warn('coto-pay gate=postal');
    return Response.json({ error: 'Ese código postal no es válido.' }, { status: 400 });
  }
  const city = typeof body.city === 'string' ? body.city.trim() : '';
  if (!city) {
    console.warn('coto-pay gate=city');
    return Response.json({ error: MISSING_CITY_COPY }, { status: 400 });
  }
  const fulfillment: Fulfillment = body.fulfillment === 'pickup' ? 'pickup' : 'home';
  const street = typeof body.street === 'string' ? body.street.trim() : '';
  const number = typeof body.number === 'string' ? body.number.trim() : '';
  const complement = typeof body.complement === 'string' ? body.complement.trim() : '';
  if (fulfillment === 'home' && (!street || !number)) {
    console.warn('coto-pay gate=street');
    return Response.json({ error: 'Falta la calle o el número de esta compra.' }, { status: 400 });
  }

  let lines: PricedLine[];
  try {
    const priced = await priceCotoCart(
      cart.cartId,
      cart.lines.map((line) => ({ id: line.skuId, quantity: line.quantity })),
      cotoPricer(),
    );
    lines = priced.lines.map((line) => ({
      skuId: line.skuId,
      name: line.name,
      quantity: line.quantity,
      unitCentavos: line.unitPrice.centavos,
      available: line.available,
    }));
  } catch {
    return Response.json({ error: 'No pudimos cotizar un producto de Coto.' }, { status: 400 });
  }

  const quoted = quoteFromPriced({
    lines,
    clientTotalCentavos: cart.total.centavos,
    pairs: snapshot?.pairs ?? [],
    postalCode,
    coverage: 'shopper',
    fulfillment,
    homeMinimumCentavos: row.coto.homeMinimumCentavos,
  });
  if (!quoted.ok) {
    return Response.json(
      quoted.code ? { error: quoted.error, code: quoted.code } : { error: quoted.error },
      { status: 400 },
    );
  }
  // Caps are the operator's spend, the ticket, not the USDC lock (ticket + fee).
  // Unset caps read 0, so an operator quote is refused until a person sets them.
  if (!orderFitsCaps('coto', quoted.quote.cotoTicketCentavos, {
    perOrder: row.caps.coto.per_order_centavos,
    daily: row.caps.coto.daily_centavos,
  })) {
    console.warn('[checkout] fulfillment', 'coto', 'cap');
    return Response.json({ error: BLOCKED }, { status: 400 });
  }

  let rate;
  try {
    const override = Number(process.env.ARS_PER_USD);
    rate = await quoteRate(Number.isFinite(override) && override > 0 ? { override } : {});
  } catch {
    return Response.json({ error: 'No pudimos cotizar el cambio. Probá de nuevo en un rato.' }, { status: 503 });
  }
  const amountCents = arsToUsdCents(quoted.quote.lockCentavos as never, rate.arsPerUsd, 0);
  const amount = centsToUnits(amountCents).toString();
  const timeoutSecs = cotoOperatorTimeoutSecs(row.coto.operatorWaitMinutes);
  const orderId = toHex(newOrderId());
  const hash = toHex(await basketHash(pricedCart(cart.cartId, lines, quoted.quote.cotoTicketCentavos)));
  const ids = contractIds(DEFAULT_NETWORK);
  await checkoutStore().set({
    checkoutKind: COTO_REAL_KIND,
    orderId,
    buyer: address,
    amount,
    amountCents,
    basketHash: hash,
    arsPerUsd: rate.arsPerUsd,
    rateSource: rate.source,
    postalCode,
    city,
    fulfillment,
    shippingProvisionCentavos: quoted.quote.shippingProvisionCentavos,
    lockCentavos: quoted.quote.lockCentavos,
    ...(fulfillment === 'home'
      ? {
          resolvedAddress: {
            postalCode,
            street,
            number,
            city,
            ...(complement ? { complement } : {}),
          },
        }
      : {}),
    timeoutSecs,
    totalDisplay: quoted.quote.lockCentavos.toString(),
    retailer: 'coto',
    lines: lines.map((line) => ({
      name: line.name,
      skuId: line.skuId,
      quantity: line.quantity,
      lineTotal: String(line.unitCentavos * line.quantity),
    })),
    handoffUrl: null,
    createdAt: Date.now(),
    mode: 'live',
    fulfillmentMode: { mode: 'operator' },
  });
  return Response.json({
    ...quoted.quote,
    checkoutKind: COTO_REAL_KIND,
    coverage: 'ok',
    orderId,
    basketHash: hash,
    timeoutSecs,
    programId: ids.escrowId,
    usdcMint: ids.usdcId,
    amount,
    amountCents,
    amountDisplay: `${(amountCents / 100).toFixed(2)} USDC`,
    arsPerUsd: rate.arsPerUsd,
    rateSource: rate.source,
  });
}

function pricedCart(cartId: string, lines: readonly PricedLine[], ticketCentavos: number): Cart {
  return {
    retailer: 'coto',
    cartId,
    messages: [],
    total: { centavos: ticketCentavos, display: String(ticketCentavos) },
    lines: lines.map((line, index) => ({
      index,
      skuId: line.skuId,
      name: line.name,
      quantity: line.quantity,
      sellerId: 'coto',
      unitPrice: { centavos: line.unitCentavos, display: String(line.unitCentavos) },
      lineTotal: { centavos: line.unitCentavos * line.quantity, display: String(line.unitCentavos * line.quantity) },
      available: line.available,
    })),
  };
}
