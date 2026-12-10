import assert from 'node:assert/strict';
import { mock, describe, it } from 'node:test';

import { cotoRealJobBody, readCotoViewer, sandboxOrigin } from '../checkout/sandbox.ts';

describe('coto real sandbox body', () => {
  it('sends the delivery address and no Día login or card', () => {
    const body = cotoRealJobBody(
      'a'.repeat(64),
      [{ name: 'Leche', quantity: 1, sku: 'sku-1' }],
      { fulfillment: 'home', city: 'CABA', delivery: { postalCode: '1425', street: 'Calle', number: '10', city: 'CABA' } },
    );
    assert.equal(body.mode, 'coto_real');
    assert.equal(body.delivery?.street, 'Calle');
    const json = JSON.stringify(body);
    assert.equal(json.includes('password'), false);
    assert.equal(json.includes('pan'), false);
    assert.equal(json.includes('shopper'), false);
    assert.equal(json.includes('card'), false);
  });

  it('never carries a card in either fulfillment', () => {
    const sentinel = 'SENTINEL-CARD-VALUE';
    const home = cotoRealJobBody('a'.repeat(64), [{ name: 'Leche', quantity: 1, sku: 'sku-1' }], {
      fulfillment: 'home',
      city: 'CABA',
      delivery: { postalCode: '1425', street: 'Calle', number: '10', city: 'CABA' },
    });
    const pickup = cotoRealJobBody('b'.repeat(64), [{ name: 'Leche', quantity: 1, sku: 'sku-1' }], {
      fulfillment: 'pickup',
      city: 'CABA',
    });
    for (const body of [home, pickup]) {
      assert.equal('card' in body, false);
      const json = JSON.stringify(body);
      assert.equal(json.includes('card'), false);
      assert.equal(json.includes('pan'), false);
      assert.equal(json.includes(sentinel), false);
    }
    const withUrl = cotoRealJobBody('c'.repeat(64), [
      { name: 'Leche', quantity: 1, sku: 'sku-1', url: 'https://www.coto.com.ar/product/leche' },
      { name: 'Manteca TONADITA 100 g', quantity: 1, sku: 'sku-2' },
    ], { fulfillment: 'pickup', city: 'CABA' });
    assert.equal(withUrl.items[0]?.url, 'https://www.coto.com.ar/product/leche');
    assert.equal('url' in withUrl.items[1]!, false);
    assert.equal(JSON.stringify(withUrl.items).includes('/producto/'), false);
    assert.equal(pickup.city, 'CABA');
    assert.equal(pickup.delivery, undefined);
    assert.equal(JSON.stringify(pickup).includes('street'), false);
  });
});

describe('startCotoRealJob operator wait', () => {
  it('sends operator_wait_ms equal to the configured minutes', async () => {
    const { __setConfigForTests } = await import('../config.ts');
    const { startCotoRealJob } = await import('../checkout/sandbox.ts');
    __setConfigForTests({
      checkout: { coto: { mode: 'operator', operator_wait_minutes: 45 } },
    });
    let sent: { operator_wait_ms?: number } | undefined;
    const fetchMock = mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as { operator_wait_ms?: number };
      return Response.json({ job_id: 'job-wait' });
    });
    try {
      const id = await startCotoRealJob(
        'a'.repeat(64),
        [{ name: 'Leche', quantity: 1, sku: 'sku-1' }],
        { fulfillment: 'pickup', city: 'CABA' },
        { NODE_ENV: 'test', SANDBOX_URL: 'https://sandbox.example', SANDBOX_TOKEN: 'tok' },
      );
      assert.equal(id, 'job-wait');
      assert.equal(sent?.operator_wait_ms, 45 * 60_000);
    } finally {
      fetchMock.mock.restore();
      __setConfigForTests(null);
    }
  });
});

describe('readCotoViewer', () => {
  const env = { NODE_ENV: 'test' as const, SANDBOX_URL: 'https://sandbox.example/sandbox', SANDBOX_TOKEN: 'tok' };

  it('reads the url, the ticket and the job id from the sandbox origin', async () => {
    assert.equal(sandboxOrigin(env), 'https://sandbox.example');
    const fetchMock = mock.method(globalThis, 'fetch', async () =>
      Response.json({
        url: 'https://sandbox.example/viewer/?job=job1&part=screen',
        ticket: 'a'.repeat(43),
        job_id: 'job1',
      }),
    );
    try {
      const viewer = await readCotoViewer('job1', env);
      assert.deepEqual(viewer, {
        url: 'https://sandbox.example/viewer/?job=job1&part=screen',
        ticket: 'a'.repeat(43),
        jobId: 'job1',
      });
    } finally {
      fetchMock.mock.restore();
    }
  });

  it('rejects a viewer URL on a foreign origin', async () => {
    const fetchMock = mock.method(globalThis, 'fetch', async () =>
      Response.json({
        url: 'https://evil.example/viewer/?job=job1',
        ticket: 'a'.repeat(43),
        job_id: 'job1',
      }),
    );
    try {
      assert.equal(await readCotoViewer('job1', env), null);
    } finally {
      fetchMock.mock.restore();
    }
  });
});

const TWO = {
  NODE_ENV: 'test',
  SANDBOX_URLS: 'https://coto-1.example,https://coto-2.example',
  SANDBOX_TOKEN: 'tok',
} as NodeJS.ProcessEnv;

function twoInstanceFetch(viewerUrl?: string) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.endsWith('/accounts')) {
      const ids = url.startsWith('https://coto-2.example') ? ['coto-2'] : ['coto-1'];
      return Response.json({ ids });
    }
    if (url.includes('/viewer')) {
      const origin = new URL(url).origin;
      return Response.json({
        url: viewerUrl ?? `${origin}/viewer/?job=job-coto-2&part=screen`,
        ticket: 'b'.repeat(43),
        job_id: 'job-coto-2',
      });
    }
    return Response.json({ job_id: 'job-coto-2' });
  });
  return { calls, fetchMock };
}

describe('coto real instance routing', () => {
  it('job for coto-2 posts to the coto-2 instance', async () => {
    const { __setConfigForTests } = await import('../config.ts');
    const { startCotoRealJob } = await import('../checkout/sandbox.ts');
    __setConfigForTests({ checkout: { coto: { mode: 'operator', operator_wait_minutes: 30 } } });
    const { calls, fetchMock } = twoInstanceFetch();
    try {
      const id = await startCotoRealJob(
        'a'.repeat(64),
        [{ name: 'Leche', quantity: 1, sku: 'sku-1' }],
        { fulfillment: 'pickup', city: 'CABA', accountId: 'coto-2' },
        TWO,
      );
      assert.equal(id, 'job-coto-2');
      const post = calls.find((call) => call.method === 'POST');
      assert.equal(post?.url, 'https://coto-2.example/jobs');
      const body = JSON.parse(post?.body ?? '{}') as { account_id?: string };
      assert.equal(body.account_id, 'coto-2');
      assert.equal(calls.some((call) => call.method === 'POST' && call.url.startsWith('https://coto-1.example')), false);
    } finally {
      fetchMock.mock.restore();
      __setConfigForTests(null);
    }
  });

  it('viewer for a coto-2 job is read from the coto-2 instance', async () => {
    const { __setConfigForTests } = await import('../config.ts');
    const { startCotoRealJob, readCotoViewer } = await import('../checkout/sandbox.ts');
    __setConfigForTests({ checkout: { coto: { mode: 'operator', operator_wait_minutes: 30 } } });
    const { calls, fetchMock } = twoInstanceFetch();
    try {
      const id = await startCotoRealJob(
        'b'.repeat(64),
        [{ name: 'Leche', quantity: 1, sku: 'sku-1' }],
        { fulfillment: 'pickup', city: 'CABA', accountId: 'coto-2' },
        TWO,
      );
      calls.length = 0;
      const viewer = await readCotoViewer(id, TWO);
      assert.equal(viewer?.url, 'https://coto-2.example/viewer/?job=job-coto-2&part=screen');
      assert.equal(calls.some((call) => call.url.startsWith('https://coto-2.example/jobs/')), true);
      assert.equal(calls.some((call) => call.url.startsWith('https://coto-1.example/jobs/')), false);
    } finally {
      fetchMock.mock.restore();
      __setConfigForTests(null);
    }
  });

  it('viewer url from another origin is still refused', async () => {
    const { __setConfigForTests } = await import('../config.ts');
    const { startCotoRealJob, readCotoViewer } = await import('../checkout/sandbox.ts');
    __setConfigForTests({ checkout: { coto: { mode: 'operator', operator_wait_minutes: 30 } } });
    const { fetchMock } = twoInstanceFetch('https://coto-1.example/viewer/?job=job-coto-2&part=screen');
    try {
      const id = await startCotoRealJob(
        'c'.repeat(64),
        [{ name: 'Leche', quantity: 1, sku: 'sku-1' }],
        { fulfillment: 'pickup', city: 'CABA', accountId: 'coto-2' },
        TWO,
      );
      assert.equal(await readCotoViewer(id, TWO), null);
    } finally {
      fetchMock.mock.restore();
      __setConfigForTests(null);
    }
  });

  it('poll with two instances and no remembered base neither fails nor calls the other instance', async () => {
    const { readJob } = await import('../checkout/sandbox.ts');
    const env = {
      NODE_ENV: 'test',
      SANDBOX_URL: 'https://coto-1.example',
      SANDBOX_URLS: 'https://coto-1.example,https://coto-2.example',
      SANDBOX_TOKEN: 'tok',
    } as NodeJS.ProcessEnv;
    const calls: string[] = [];
    const fetchMock = mock.method(globalThis, 'fetch', async (input: unknown) => {
      calls.push(String(input));
      return new Response('missing', { status: 404 });
    });
    try {
      await assert.rejects(() => readJob('job-no-base', env), /sandbox job base unknown/);
      assert.equal(
        calls.some((url) => url.includes('coto-1.example') || url.includes('coto-2.example')),
        false,
      );
    } finally {
      fetchMock.mock.restore();
    }
  });
});
