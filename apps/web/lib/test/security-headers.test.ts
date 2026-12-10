import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEPLOYMENTS, NETWORK_IDS } from '../deployments.ts';
import { adminDocumentCsp } from '../admin/gate.ts';
import { appContentSecurityPolicy, appSecurityHeaders, fixtureSecurityHeaders } from '../security-headers.ts';

const none = { ga: '', meta: '', clarity: '', posthog: false };
const header = (name: string, env = 'production') =>
  appSecurityHeaders(env, none).find((h) => h.key === name)?.value;

describe('shopper security headers', () => {
  it('cannot be framed by another site', () => {
    assert.match(appContentSecurityPolicy('production', none), /frame-ancestors 'none'/);
    assert.equal(header('X-Frame-Options'), 'DENY');
  });

  it('sends the same baseline as www', () => {
    assert.equal(header('X-Content-Type-Options'), 'nosniff');
    assert.equal(header('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.match(header('Permissions-Policy') ?? '', /camera=\(self\).*microphone=\(self\)/);
    assert.doesNotMatch(header('Permissions-Policy') ?? '', /camera=\(\)/);
    assert.match(header('Strict-Transport-Security') ?? '', /max-age=31536000/);
    assert.equal(header('Strict-Transport-Security', 'development'), undefined);
  });

  it('allows exactly what the page talks to', () => {
    const csp = appContentSecurityPolicy('production', none);
    assert.match(csp, /script-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    assert.match(csp, /frame-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    assert.match(csp, /connect-src [^;]*https:\/\/sdk\.api\.pollar\.xyz/);
    assert.match(csp, /img-src [^;]*https:\/\/\*\.vtexassets\.com/);
    assert.match(csp, /img-src [^;]*https:\/\/static\.cotodigital3\.com\.ar/);
    assert.doesNotMatch(csp, /img-src [^;]*\*\.cotodigital3/);
    assert.match(csp, /object-src 'none'/);
    assert.doesNotMatch(csp, /'unsafe-eval'/);
  });

  it('RULE: every chain host the app can be pointed at is in connect-src', () => {
    const csp = appContentSecurityPolicy('production', none);
    const connect = csp.split(';').find((d) => d.trim().startsWith('connect-src')) ?? '';
    for (const net of NETWORK_IDS) {
      for (const url of [DEPLOYMENTS[net].horizonUrl, DEPLOYMENTS[net].rpcUrl]) {
        assert.ok(connect.includes(new URL(url).origin), `${net}: ${url} is not in connect-src`);
      }
    }
  });
});

describe('the checkout fixture exception', () => {
  const fixture = (env: string | undefined, name: string) =>
    fixtureSecurityHeaders(env, none).find((h) => h.key === name)?.value;

  it('RULE: production gets no exception at all', () => {
    assert.deepEqual(fixtureSecurityHeaders('production', none), []);
  });

  it('lets us, and only us, frame it in development', () => {
    assert.match(fixture('development', 'Content-Security-Policy')!, /frame-ancestors 'self'/);
    assert.equal(fixture('development', 'X-Frame-Options'), 'SAMEORIGIN');
  });
});

describe('admin viewer frame-src', () => {
  it('adds the sandbox origin on the admin document and leaves it off the shopper policy', () => {
    const shopper = appContentSecurityPolicy('production', none);
    assert.equal(shopper.includes('https://sandbox.example'), false);
    const admin = adminDocumentCsp({ NODE_ENV: 'production', SANDBOX_URL: 'https://sandbox.example/v1' });
    const frame = admin.split(';').find((part) => part.trim().startsWith('frame-src')) ?? '';
    assert.match(frame, /https:\/\/sandbox\.example(?![\w.-])/);
    assert.equal(admin.split('frame-src').length - 1, 1);
    const bare = adminDocumentCsp({ NODE_ENV: 'production' });
    assert.equal(bare.includes('sandbox.example'), false);
  });

  it('admin frame-src lists every instance origin', () => {
    const admin = adminDocumentCsp({
      NODE_ENV: 'production',
      SANDBOX_URLS: 'https://one.example/v1, https://two.example',
      SANDBOX_URL: 'https://ignored.example',
    });
    const frame = admin.split(';').find((part) => part.trim().startsWith('frame-src')) ?? '';
    assert.match(frame, /https:\/\/one\.example(?![\w.-])/);
    assert.match(frame, /https:\/\/two\.example(?![\w.-])/);
    assert.equal(frame.includes('one.example/v1'), false);
    assert.equal(frame.includes('ignored.example'), false);
    assert.equal(admin.split('frame-src').length - 1, 1);
    const shopper = appContentSecurityPolicy('production', none);
    assert.equal(shopper.includes('one.example'), false);
    assert.equal(shopper.includes('two.example'), false);
  });

  it('a non-https instance is left out', () => {
    const admin = adminDocumentCsp({
      NODE_ENV: 'development',
      SANDBOX_URLS: 'https://one.example, http://insecure.example:8081',
    });
    const frame = admin.split(';').find((part) => part.trim().startsWith('frame-src')) ?? '';
    assert.match(frame, /https:\/\/one\.example(?![\w.-])/);
    assert.equal(frame.includes('insecure.example'), false);
  });
});
