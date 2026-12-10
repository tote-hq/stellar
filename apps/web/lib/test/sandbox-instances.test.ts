import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { accountMap, baseFor, instanceUrls } from '../checkout/sandbox-instances.ts';

describe('sandbox instances', () => {
  it('falls back to SANDBOX_URL', () => {
    const env = { NODE_ENV: 'production', SANDBOX_URL: 'https://only.example/sandbox/' } as NodeJS.ProcessEnv;
    assert.deepEqual(instanceUrls(env), ['https://only.example/sandbox']);
    const blank = {
      NODE_ENV: 'production',
      SANDBOX_URLS: '  ,  ',
      SANDBOX_URL: 'https://only.example',
    } as NodeJS.ProcessEnv;
    assert.deepEqual(instanceUrls(blank), ['https://only.example']);
    const listed = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://a.example',
      SANDBOX_URL: 'https://only.example',
    } as NodeJS.ProcessEnv;
    assert.deepEqual(instanceUrls(listed), ['https://a.example']);
  });

  it('dedupes and rejects http outside dev', () => {
    const prod = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://a.example, https://a.example/, http://insecure.example, https://b.example, not-a-url, https://b.example',
    } as NodeJS.ProcessEnv;
    assert.deepEqual(instanceUrls(prod), ['https://a.example', 'https://b.example']);
    const dev = {
      NODE_ENV: 'development',
      SANDBOX_URLS: 'http://localhost:8080, http://localhost:8080/, https://a.example, http://127.0.0.1:8081',
    } as NodeJS.ProcessEnv;
    assert.deepEqual(instanceUrls(dev), ['http://localhost:8080', 'https://a.example', 'http://127.0.0.1:8081']);
  });

  it('maps each reported id to its instance', async () => {
    const env = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://one.example, https://two.example',
      SANDBOX_TOKEN: 'tok',
    } as NodeJS.ProcessEnv;
    const seen: { url: string; authorization: string | null }[] = [];
    const fetchMock = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seen.push({ url, authorization: headers.get('authorization') });
      if (url === 'https://one.example/accounts') return Response.json({ ids: ['coto-1', 3, '  '] });
      if (url === 'https://two.example/accounts') return Response.json({ ids: ['coto-2'] });
      return new Response('no', { status: 404 });
    }) as typeof fetch;
    try {
      const map = await accountMap(env);
      assert.deepEqual([...map.entries()], [
        ['coto-1', 'https://one.example'],
        ['coto-2', 'https://two.example'],
      ]);
      assert.deepEqual(seen.map((call) => call.url), [
        'https://one.example/accounts',
        'https://two.example/accounts',
      ]);
      assert.deepEqual(seen.map((call) => call.authorization), ['Bearer tok', 'Bearer tok']);
    } finally {
      globalThis.fetch = fetchMock;
    }
  });

  it('drops an id reported by two instances and logs it', async () => {
    const env = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://one.example, https://two.example',
      SANDBOX_TOKEN: 'tok-secret',
    } as NodeJS.ProcessEnv;
    const logs: string[] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map((part) => String(part)).join(' '));
    };
    const fetchMock = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://one.example')) return Response.json({ ids: ['coto-1', 'coto-shared'] });
      return Response.json({ ids: ['coto-2', 'coto-shared'] });
    }) as typeof fetch;
    try {
      const map = await accountMap(env);
      assert.equal(map.has('coto-shared'), false);
      assert.equal(map.get('coto-1'), 'https://one.example');
      assert.equal(map.get('coto-2'), 'https://two.example');
      const logged = logs.join('\n');
      assert.match(logged, /coto-shared/);
      assert.match(logged, /two instances/);
      assert.equal(logged.includes('tok-secret'), false);
    } finally {
      console.error = previous;
      globalThis.fetch = fetchMock;
    }
  });

  it('an instance that times out reports nothing', async () => {
    const env = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://slow.example, https://fast.example',
    } as NodeJS.ProcessEnv;
    const fetchMock = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://fast.example')) return Promise.resolve(Response.json({ ids: ['coto-2'] }));
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        // AbortSignal.timeout does not ref the event loop. A ref'd timer holds
        // the runner until that abort, which is the 3s path this test covers.
        let holding: ReturnType<typeof setTimeout> | undefined;
        const finish = (err: unknown) => {
          if (holding !== undefined) clearTimeout(holding);
          reject(err);
        };
        const onAbort = () => {
          finish(signal?.reason ?? new DOMException('timeout', 'TimeoutError'));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        holding = setTimeout(() => {
          finish(new Error('the 3s timeout did not abort the slow instance'));
        }, 15_000);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }) as typeof fetch;
    try {
      const map = await accountMap(env);
      assert.deepEqual([...map.entries()], [['coto-2', 'https://fast.example']]);
      assert.equal(map.has('coto-1'), false);
    } finally {
      globalThis.fetch = fetchMock;
    }
  });

  it('baseFor unknown account is null', async () => {
    const env = {
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://one.example',
    } as NodeJS.ProcessEnv;
    const fetchMock = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ ids: ['coto-1'] })) as typeof fetch;
    try {
      assert.equal(await baseFor('coto-9', env), null);
      assert.equal(await baseFor('coto-1', env), 'https://one.example');
    } finally {
      globalThis.fetch = fetchMock;
    }
  });
});
