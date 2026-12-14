import assert from 'node:assert/strict';
import { after, beforeEach, describe, it, mock } from 'node:test';

delete process.env.DATABASE_URL;

const ORDER = 'ab'.repeat(32);
const ENV = { SANDBOX_URL: 'https://sandbox.trace.test', SANDBOX_TOKEN: 'tok' } as unknown as NodeJS.ProcessEnv;
const seen: { url: string; headers: Record<string, string> }[] = [];

function headersOf(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

describe('x-chg-trace on sandbox calls (#278)', () => {
  beforeEach(() => {
    seen.length = 0;
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      seen.push({ url, headers: headersOf(init) });
      if (url.endsWith('/jobs')) return Response.json({ job_id: 'job-trace' });
      return Response.json({ job_id: 'job-trace', status: 'running', phase: 'queued' });
    });
  });

  after(() => {
    mock.reset();
  });

  it('startCotoRealJob sends x-chg-trace with the order id', async () => {
    const { startCotoRealJob } = await import('../checkout/sandbox.ts');
    const id = await startCotoRealJob(ORDER, [{ name: 'Leche', quantity: 1, sku: '1' }], {
      fulfillment: 'pickup',
      city: 'CABA',
    }, ENV);
    assert.equal(id, 'job-trace');
    const post = seen.find((row) => row.url.endsWith('/jobs'));
    assert.equal(post?.headers['x-chg-trace'], ORDER);
  });

  it('readJob sends x-chg-trace when given an order', async () => {
    const { readJob } = await import('../checkout/sandbox.ts');
    await readJob('job-trace', ENV, ORDER);
    assert.equal(seen.at(-1)?.headers['x-chg-trace'], ORDER);
    await readJob('job-trace', ENV);
    assert.equal('x-chg-trace' in (seen.at(-1)?.headers ?? {}), false);
  });

  it('a non-hex trace is not sent', async () => {
    const { readJob, traceHeader } = await import('../checkout/sandbox.ts');
    assert.deepEqual(traceHeader('order-1'), {});
    assert.deepEqual(traceHeader('AB'.repeat(32)), {});
    assert.deepEqual(traceHeader(undefined), {});
    await readJob('job-trace', ENV, 'not-an-order; drop table');
    assert.equal('x-chg-trace' in (seen.at(-1)?.headers ?? {}), false);
  });
});
