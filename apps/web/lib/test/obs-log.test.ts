import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { __setObsSinkForTests, obsLog } from '../obs/log.ts';

const ORDER = 'ab'.repeat(32);

describe('obs log (#278)', () => {
  const lines: string[] = [];
  __setObsSinkForTests((line) => lines.push(line));
  afterEach(() => {
    lines.length = 0;
  });

  it('writes one JSON line with flow and event', () => {
    obsLog('checkout', 'quote', { orderId: ORDER, centavos: 247400 });
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes('\n'), false);
    assert.deepEqual(JSON.parse(lines[0]!), { orderId: ORDER, centavos: 247400, flow: 'checkout', event: 'quote' });
  });

  it('drops keys outside the allowlist', () => {
    obsLog('checkout', 'quote', { orderId: ORDER, street: 'Aguirre 325', email: 'a@b.co', message: 'boom' });
    const row = JSON.parse(lines[0]!);
    assert.equal('street' in row, false);
    assert.equal('email' in row, false);
    assert.equal('message' in row, false);
    assert.equal(lines[0]!.includes('Aguirre'), false);
  });

  it('drops a replayId that is not a session id', () => {
    obsLog('checkout', 'replay', { replayId: 'not-a-session' });
    assert.equal('replayId' in JSON.parse(lines[0]!), false);
    obsLog('checkout', 'replay', { replayId: '0193b2a0-7c1e-7a3b-9f00-1234567890ab' });
    assert.equal(JSON.parse(lines[1]!).replayId, '0193b2a0-7c1e-7a3b-9f00-1234567890ab');
  });

  it('never throws on a circular value', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    assert.doesNotThrow(() => obsLog('checkout', 'quote', { outcome: loop as never, reason: 'ok' }));
    assert.doesNotThrow(() => obsLog('checkout', 'quote', loop));
    const row = JSON.parse(lines[0]!);
    assert.equal('outcome' in row, false);
    assert.equal(row.reason, 'ok');
  });
});
