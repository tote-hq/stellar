import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { replayLink, timelineRows, type TimelineEvent } from '../admin/order-timeline.ts';

function ev(kind: string, at: number, source = 'web', detail: Record<string, unknown> = {}, seq: number | null = null): TimelineEvent {
  return { source, seq, kind, at, detail };
}

describe('order timeline (#278)', () => {
  it('rows sort by time and label source', () => {
    const rows = timelineRows([
      ev('phase', 3000, 'sandbox', { phase: 'shop' }, 1),
      ev('quote', 1000, 'web', { chain: 'coto', centavos: 247400 }),
      ev('job_started', 2000, 'web', { jobId: 'job-1' }),
    ]);
    assert.deepEqual(rows.map((row) => row.label), ['Cotización', 'Compra iniciada', 'Fase']);
    assert.deepEqual(rows.map((row) => row.source), ['Web', 'Web', 'Sandbox']);
    assert.equal(rows[0]!.facts, 'chain=coto · centavos=247400');
    assert.equal(rows[2]!.facts, 'phase=shop');
    assert.equal(rows[0]!.time, '00:00:01');
  });

  it('operator rows name the admin stamp, shopper rows say shopper', () => {
    const rows = timelineRows([
      ev('operator_takeover', 1, 'sandbox', { admin: '0123456789ab', phase: 'shop' }, 1),
      ev('operator_alerted', 2, 'sandbox', { pageKind: 'captcha' }, 2),
      ev('operator_handback', 3, 'sandbox', { admin: 'not a stamp' }, 3),
      ev('shopper_answer', 4, 'sandbox', { outcome: 'applied' }, 4),
      ev('quote', 5),
    ]);
    assert.deepEqual(rows.map((row) => row.actor), ['operador 0123456789ab', 'operador', 'operador', 'comprador', null]);
  });

  it('a replay link renders only with a replayUrl', () => {
    const url = 'https://us.posthog.com/project/12345/replay/0193b2a0-7c1e-7a3b-9f00-1234567890ab';
    assert.equal(replayLink(url), url);
    assert.equal(replayLink(null), null);
    assert.equal(replayLink(''), null);
    assert.equal(replayLink('javascript:alert(1)'), null);
    assert.equal(replayLink('https://evil.example/project/1/replay/0193b2a0-7c1e-7a3b-9f00-1234567890ab'), null);
  });

  it('an unknown kind renders as its code', () => {
    const rows = timelineRows([ev('brand_new_kind', 1, 'web', { street: 'Aguirre 325', outcome: 'ok' })]);
    assert.equal(rows[0]!.label, 'brand_new_kind');
    assert.equal(rows[0]!.facts, 'outcome=ok');
  });
});
