import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { POSTHOG_PROXY_PATH } from '../posthog-path.ts';
import {
  applyPostHogConsent,
  identifyWallet,
  initOptions,
  initPostHog,
  resetPostHog,
  type PostHogClient,
  type PostHogInitOptions,
} from '../posthog.ts';

const UUID = '11111111-1111-4111-8111-111111111111';
const ADDRESS = `G${'A'.repeat(55)}`;

type CookieHost = { document?: { cookie: string } };

function withCookie(cookie: string, run: () => void): void {
  const host = globalThis as CookieHost;
  const previous = host.document;
  host.document = { cookie };
  try {
    run();
  } finally {
    if (previous === undefined) delete host.document;
    else host.document = previous;
  }
}


describe('posthog client', { concurrency: 1 }, () => {
  test('an empty key does nothing, and a set key identifies only a uuid', () => {
    const previous = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    const calls: string[] = [];
    const client = {
      init(key: string, options: { api_host?: string }) {
        calls.push(`init:${key}:${options.api_host ?? ''}`);
      },
      opt_in_capturing() {},
      opt_out_capturing() {},
      identify(id: string) {
        calls.push(`id:${id}`);
      },
      reset() {},
      startSessionRecording() {},
      capture() {},
    } satisfies PostHogClient;

    delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
    initPostHog(client);
    identifyWallet(UUID);
    identifyWallet(ADDRESS);
    assert.equal(calls.length, 0);

    process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test';
    let options: PostHogInitOptions | undefined;
    const live: PostHogClient = {
      init(_key, opts) {
        options = opts;
      },
      opt_in_capturing() {},
      opt_out_capturing() {},
      startSessionRecording() {},
      identify(id: string) {
        calls.push(`id:${id}`);
      },
      reset() {},
      capture() {},
    };
    initPostHog(live);
    assert.equal(options?.opt_out_capturing_by_default, true);
    assert.equal(options?.disable_session_recording, true);
    assert.equal(options?.autocapture, false);
    assert.equal(options?.capture_pageview, 'history_change');
    assert.equal(options?.capture_pageleave, 'if_capture_pageview');
    assert.equal(options?.before_send, initOptions().before_send);
    const hook = options?.before_send;
    assert.ok(hook);
    const plain = 'https://app.changuito.me/privacidad';
    assert.equal(hook({ event: '$pageview', properties: { $current_url: plain } }).properties.$current_url, plain);
    const dirty = 'https://app.changuito.me/dev/checkout?retailer=dia&total=%241.234#paid';
    const cleaned = hook({
      event: '$pageview',
      properties: { $current_url: dirty, $referrer: dirty, $pathname: '/dev/checkout' },
    });
    assert.equal(cleaned.properties.$current_url, 'https://app.changuito.me/dev/checkout#paid');
    assert.equal(cleaned.properties.$referrer, 'https://app.changuito.me/dev/checkout#paid');
    assert.equal(cleaned.properties.$pathname, '/dev/checkout');
    const hashed = hook({
      event: '$pageleave',
      properties: { $current_url: 'https://app.changuito.me/path#a?b' },
    });
    assert.equal(hashed.properties.$current_url, 'https://app.changuito.me/path#a?b');
    const other = hook({ event: 'session_start', properties: { $current_url: dirty } });
    assert.equal(other.properties.$current_url, dirty);
    assert.equal(options?.persistence, 'localStorage+cookie');
    assert.equal(options?.disable_surveys, true);
    assert.equal(options?.api_host, POSTHOG_PROXY_PATH);
    assert.equal(options?.ui_host, 'https://us.posthog.com');
    const recording = options?.session_recording;
    assert.ok(recording);
    assert.equal(recording.maskAllInputs, true);
    assert.equal(recording.maskTextSelector, '.ph-mask');
    assert.equal(recording.blockSelector, '.ph-no-capture');

    identifyWallet(ADDRESS);
    identifyWallet(UUID);
    assert.deepEqual(calls, [`id:${UUID}`]);

    if (previous === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
    else process.env.NEXT_PUBLIC_POSTHOG_KEY = previous;
  });

  test('applyPostHogConsent inits only when the choice is granted', () => {
    const previous = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test';
    const inits: PostHogInitOptions[] = [];
    const calls: string[] = [];
    const client: PostHogClient = {
      init(_key, options) {
        inits.push(options);
        calls.push('init');
      },
      opt_in_capturing() {
        calls.push('in');
      },
      opt_out_capturing() {
        calls.push('out');
      },
      startSessionRecording() {
        calls.push('rec');
      },
      identify() {},
      reset() {},
      capture() {},
    };

    try {
      applyPostHogConsent(null, client);
      applyPostHogConsent('denied', client);
      assert.deepEqual(calls, []);

      applyPostHogConsent('granted', client);
      applyPostHogConsent('granted', client);
      assert.deepEqual(inits, [initOptions()]);

      applyPostHogConsent('denied', client);
      assert.equal(inits.length, 1);
      assert.equal(calls[calls.length - 1], 'out');
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
      else process.env.NEXT_PUBLIC_POSTHOG_KEY = previous;
    }
  });

  test('logout reset opts back in while consent stays granted', () => {
    const previous = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test';
    const calls: string[] = [];
    const client: PostHogClient = {
      init() {},
      opt_in_capturing() {
        calls.push('opt_in');
      },
      opt_out_capturing() {},
      startSessionRecording() {
        calls.push('record');
      },
      identify() {},
      reset() {
        calls.push('reset');
      },
      capture() {},
    };
    initPostHog(client);
    try {
      for (const cookie of ['', 'chg_consent=denied']) {
        calls.length = 0;
        withCookie(cookie, () => resetPostHog());
        assert.deepEqual(calls, ['reset'], cookie || 'unset');
      }
      calls.length = 0;
      withCookie('chg_consent=granted', () => resetPostHog());
      assert.deepEqual(calls, ['reset', 'opt_in', 'record']);
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
      else process.env.NEXT_PUBLIC_POSTHOG_KEY = previous;
    }
  });
});

describe('replayHeaders (#278)', { concurrency: 1 }, () => {
  const SESSION = '0193b2a0-7c1e-7a3b-9f00-1234567890ab';

  function stand(id: unknown = SESSION): PostHogClient {
    return {
      init() {},
      opt_in_capturing() {},
      opt_out_capturing() {},
      startSessionRecording() {},
      identify() {},
      reset() {},
      capture() {},
      get_session_id: () => id as string,
    };
  }

  test('initOptions turns on console log recording', () => {
    assert.equal(initOptions().enable_recording_console_log, true);
    assert.equal(initOptions().session_recording.maskAllInputs, true);
  });

  test('replayHeaders is empty when PostHog is not running', async () => {
    const { __resetPostHogForTests, replayHeaders } = await import('../posthog.ts');
    __resetPostHogForTests();
    withCookie('chg_consent=granted', () => assert.deepEqual(replayHeaders(), {}));
  });

  test('replayHeaders is empty before consent', async () => {
    const { __resetPostHogForTests, replayHeaders } = await import('../posthog.ts');
    __resetPostHogForTests();
    initPostHog(stand(), 'phc_test');
    withCookie('', () => assert.deepEqual(replayHeaders(), {}));
  });

  test('replayHeaders carries the session id after consent', async () => {
    const { __resetPostHogForTests, replayHeaders } = await import('../posthog.ts');
    __resetPostHogForTests();
    withCookie('chg_consent=granted', () => {
      applyPostHogConsent('granted', stand(), 'phc_test');
      assert.deepEqual(replayHeaders(), { 'x-chg-replay': SESSION });
    });
    withCookie('chg_consent=denied', () => {
      applyPostHogConsent('denied', undefined, 'phc_test');
      assert.deepEqual(replayHeaders(), {});
    });
  });

  test('replayHeaders drops an id that is not a session id', async () => {
    const { __resetPostHogForTests, replayHeaders } = await import('../posthog.ts');
    for (const bad of ['', 'abc', `${SESSION}\r\nx-evil: 1`, 42, null]) {
      __resetPostHogForTests();
      withCookie('chg_consent=granted', () => {
        applyPostHogConsent('granted', stand(bad), 'phc_test');
        assert.deepEqual(replayHeaders(), {});
      });
    }
  });
});
