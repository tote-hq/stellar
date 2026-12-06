/**
 * Pesos per USDC for the escrow quote: dolarapi's dólar cripto `compra`.
 *
 * The shopper pays in USDC and the basket is priced in pesos, so the quote
 * uses this cripto dollar, not the official rate.
 *
 * The live payload is one object, not a list of exchange rows:
 * `moneda`, `casa`, `nombre`, `compra`, `venta`, `fechaActualizacion`.
 * The number locked against is `compra`. The other fields identify the
 * quote; they are not a second rate.
 *
 * No fallback to another source. A quote at a different exchange's rate is a
 * different price, and the shopper is about to lock money against it, so a
 * dead feed fails the quote instead. A previous answer from this same source
 * is not another source: when the live call fails, that cached rate is used
 * even after the TTL. An empty cache still fails closed.
 */
import { RATE_MIN, RATE_MAX } from '@changuito/mcp/fx';

export const RATE_SOURCE = 'https://dolarapi.com/v1/dolares/cripto';
export const RATE_LABEL = 'cripto · USD';
const TTL_MS = 5 * 60_000;

export interface QuoteRate {
  arsPerUsd: number;
  source: string;
  fetchedAt: number;
}

/** dolarapi `GET /v1/dolares/cripto`. */
interface CriptoQuote {
  moneda?: string;
  casa?: string;
  nombre?: string;
  compra?: number | null;
  venta?: number | null;
  fechaActualizacion?: string;
}

/** `compra` from a dólar cripto quote. Undefined when the shape or the number is unusable. */
export function pickCriptoCompra(body: unknown): number | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const row = body as CriptoQuote;
  if (row.moneda !== 'USD' || row.casa !== 'cripto') return undefined;
  const rate = row.compra;
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= RATE_MIN && rate <= RATE_MAX ? rate : undefined;
}

let cached: QuoteRate | null = null;

export async function quoteRate(opts: { override?: number; fetchImpl?: typeof fetch; now?: number } = {}): Promise<QuoteRate> {
  const now = opts.now ?? Date.now();
  if (opts.override && opts.override >= RATE_MIN && opts.override <= RATE_MAX) {
    return { arsPerUsd: opts.override, source: 'ARS_PER_USD', fetchedAt: now };
  }
  if (cached && now - cached.fetchedAt < TTL_MS) return cached;
  try {
    const res = await (opts.fetchImpl ?? fetch)(RATE_SOURCE, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`dolarapi answered ${res.status}`);
    const rate = pickCriptoCompra(await res.json());
    if (rate === undefined) throw new Error('dolarapi has no usable cripto quote');
    cached = { arsPerUsd: rate, source: RATE_LABEL, fetchedAt: now };
    return cached;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
}
