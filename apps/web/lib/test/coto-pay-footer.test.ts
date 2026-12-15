import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * The amount and the pay button stay outside the part of the Coto modal that
 * scrolls. The layout itself is checked in e2e/coto-pay-footer.spec.ts.
 */
const modal = readFileSync(join(import.meta.dirname, '../../components/CotoRealModal.tsx'), 'utf8');
const css = readFileSync(join(import.meta.dirname, '../../app/globals.css'), 'utf8');

const footAt = modal.indexOf('<footer className="modal-pay-foot"');
const foot = modal.slice(footAt, modal.indexOf('</footer>', footAt));
const bodyAt = modal.indexOf('<div className="modal-pay-body">');
const body = modal.slice(bodyAt, modal.indexOf('{payFoot}\n', bodyAt));

describe('Coto pay footer', () => {
  it('PF-01 holds the button, the amount and the error, outside the scroller', () => {
    assert.ok(footAt > 0 && bodyAt > 0);
    assert.match(foot, /data-testid="coto-real-lock"/);
    assert.match(foot, /\{quote\.amountDisplay\}/);
    assert.match(foot, /\{alert\}/);
    assert.equal(body.includes('coto-real-lock'), false);
    assert.match(modal.slice(footAt - 120, footAt), /resume === 'fresh' && !orderId \?/);
    assert.match(css, /\.modal-pay \{[^}]*overflow: hidden/);
    assert.match(css, /\.modal-pay-body \{[^}]*overflow-y: auto/);
  });

  it('PF-01 an error shows in one place, with or without the footer', () => {
    assert.match(body, /\{payFoot \? null : alert\}/);
    assert.equal(modal.split('data-testid="coto-real-error"').length, 2);
  });

  it('PF-02 keeps the six price lines', () => {
    const lines = body.slice(body.indexOf('data-testid="coto-real-lines"'));
    for (const key of ['cotoTotal', 'diaTotal', 'gap', 'fee', 'lock', 'provision']) {
      assert.ok(lines.includes(`{copy.${key}}`), key);
    }
  });

  it('PF-03 asks for the city on pickup when the chat did not give one', () => {
    assert.match(body, /fulfillment === 'home' \|\| !cityProp\?\.trim\(\) \?[\s\S]{0,200}coto-real-city/);
  });
});
