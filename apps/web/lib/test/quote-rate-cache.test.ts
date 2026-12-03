import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RATE_LABEL, RATE_SOURCE, quoteRate } from '../checkout/rate.ts';

// The rate cache is module state, and node --test runs each file in its own
// process. These cases share it on purpose and run in order: the first proves
// an empty cache fails closed, the second seeds it, the rest read from it.

const T0 = Date.UTC(2026, 11, 3, 21, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const SEEDED = 1584.179019465;
const REFRESHED = 1601.5;

const belo = (compra: number) => [
  { exchange: 'belo', moneda: 'ARS', monedaBase: 'USD', criptomoneda: null, criptomonedaBase: 'USDT', compra: 1581, venta: 1561 },
  { exchange: 'belo', moneda: 'ARS', monedaBase: 'USD', criptomoneda: null, criptomonedaBase: 'USDC', compra, venta: compra - 25 },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fetch that records every URL it was asked for. */
function feed(respond: () => Promise<Response>) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return respond();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const notFound = () => feed(async () => new Response('', { status: 404 }));

describe('quoteRate when the feed fails', () => {
  it('fails closed when nothing was ever cached', async () => {
    const down = notFound();
    await assert.rejects(quoteRate({ fetchImpl: down.fetchImpl, now: T0 - MIN }));
    const offline = feed(async () => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(quoteRate({ fetchImpl: offline.fetchImpl, now: T0 - MIN }));
    assert.equal(down.calls.length + offline.calls.length, 2);
  });

  it('caches a good answer', async () => {
    const ok = feed(async () => json(belo(SEEDED)));
    const r = await quoteRate({ fetchImpl: ok.fetchImpl, now: T0 });
    assert.equal(r.arsPerUsd, SEEDED);
    assert.equal(r.source, RATE_LABEL);
    assert.equal(r.fetchedAt, T0);
    assert.deepEqual(ok.calls, [RATE_SOURCE]);
  });

  it('a fresh cache still skips the network', async () => {
    const never = feed(async () => {
      throw new Error('a fresh cache must not fetch');
    });
    const r = await quoteRate({ fetchImpl: never.fetchImpl, now: T0 + 4 * MIN });
    assert.equal(r.arsPerUsd, SEEDED);
    assert.equal(never.calls.length, 0);
  });

  it('past the TTL, an HTTP 404 returns the cached rate instead of throwing', async () => {
    const down = notFound();
    const r = await quoteRate({ fetchImpl: down.fetchImpl, now: T0 + 6 * MIN });
    assert.equal(r.arsPerUsd, SEEDED);
    assert.equal(r.source, RATE_LABEL);
    assert.equal(r.fetchedAt, T0, 'the fallback keeps the time of the real answer');
    assert.equal(down.calls.length, 1, 'a stale cache still tries the live feed first');
  });

  it('past the TTL, a network error returns the cached rate', async () => {
    const offline = feed(async () => {
      throw new TypeError('fetch failed');
    });
    const r = await quoteRate({ fetchImpl: offline.fetchImpl, now: T0 + 3 * HOUR });
    assert.equal(r.arsPerUsd, SEEDED);
    assert.equal(r.fetchedAt, T0);
    assert.equal(offline.calls.length, 1);
  });

  it('past the TTL, a body with no usable belo USDC row returns the cached rate', async () => {
    for (const body of [[], { error: 'nope' }, belo(1)]) {
      const bad = feed(async () => json(body));
      const r = await quoteRate({ fetchImpl: bad.fetchImpl, now: T0 + 48 * HOUR });
      assert.equal(r.arsPerUsd, SEEDED, JSON.stringify(body));
      assert.equal(r.fetchedAt, T0);
    }
  });

  it('a fallback does not make the old rate fresh again', async () => {
    const ok = feed(async () => json(belo(REFRESHED)));
    const r = await quoteRate({ fetchImpl: ok.fetchImpl, now: T0 + 48 * HOUR + MIN });
    assert.equal(ok.calls.length, 1);
    assert.equal(r.arsPerUsd, REFRESHED);
    assert.equal(r.fetchedAt, T0 + 48 * HOUR + MIN);
  });

  it('a later failure falls back to the newest good answer, not the first', async () => {
    const down = notFound();
    const r = await quoteRate({ fetchImpl: down.fetchImpl, now: T0 + 72 * HOUR });
    assert.equal(r.arsPerUsd, REFRESHED);
  });

  it('an override still wins and is not the cached rate', async () => {
    const r = await quoteRate({ override: 1500, now: T0 + 72 * HOUR });
    assert.equal(r.arsPerUsd, 1500);
    assert.equal(r.source, 'ARS_PER_USD');
    const down = notFound();
    const after = await quoteRate({ fetchImpl: down.fetchImpl, now: T0 + 72 * HOUR + MIN });
    assert.equal(after.arsPerUsd, REFRESHED);
  });
});
