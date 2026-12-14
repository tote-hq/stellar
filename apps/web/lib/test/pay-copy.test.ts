import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { escrowCopy, screenCopy } from '../checkout/copy.ts';
import { openFailureMessage } from '../checkout/failure.ts';
import { flowCopy, flowLabels } from '../checkout/flow.ts';

/** changuito-tasks#67: the escrow stays under the hood. The shopper pays. */
const LOCK = /\block(ed|ing|s)?\b|bloque/i;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'function') {
    const made = (value as (...a: unknown[]) => unknown)('12,50');
    if (typeof made === 'string') out.push(made);
  } else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));
  return out;
}

/** Quoted literals in a source file, skipping imports and bare identifiers (step keys, test ids). */
function literals(path: string): string[] {
  const src = readFileSync(new URL(path, import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^import .*$/gm, '');
  const found = src.match(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g) ?? [];
  return found.map((lit) => lit.slice(1, -1)).filter((text) => !/^[a-z_-]+$/.test(text));
}

describe('pay copy (#67)', () => {
  it('no shopper-facing checkout string says lock or bloquear', () => {
    const shown: string[] = [];
    for (const lang of ['es', 'en'] as const) {
      strings(escrowCopy(lang), shown);
      strings(screenCopy(lang), shown);
      strings(flowCopy(lang), shown);
      strings(flowLabels(lang, 'guided'), shown);
      strings(flowLabels(lang, 'headless'), shown);
    }
    shown.push(openFailureMessage(new Error('insufficient funds')), openFailureMessage(new Error('boom')));
    for (const file of [
      '../../components/CheckoutModal.tsx',
      '../../components/CotoRealModal.tsx',
      '../../app/api/checkout/start/route.ts',
      '../checkout/coto-real-start.ts',
      '../checkout/dia-operator-start.ts',
    ]) {
      shown.push(...literals(file));
    }
    assert.deepEqual(shown.filter((text) => LOCK.test(text)), []);
  });

  it('the pay CTA names the amount in both languages', () => {
    assert.equal(escrowCopy('es').lockCta('12,50'), 'Pagar 12,50 USDC');
    assert.equal(escrowCopy('en').lockCta('12,50'), 'Pay 12,50 USDC');
  });

  it('a failed open says the payment could not be processed', () => {
    assert.equal(openFailureMessage(new Error('boom')), 'No pudimos procesar el pago. Probá de nuevo.');
    assert.equal(openFailureMessage(new Error('insufficient funds')), 'No te alcanza el USDC para este pedido.');
  });
});
