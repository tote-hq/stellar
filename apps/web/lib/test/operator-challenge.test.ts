import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { shopperStatus } from '../checkout/coto-real.ts';

describe('operator challenge on the shopper status (CH-10)', () => {
  it('drops an operator challenge and forwards a question without field_ref', () => {
    const operator = shopperStatus({
      phase: 'needs_human',
      challenge: {
        id: 'op-1',
        kind: 'otp',
        audience: 'operator',
        expires_at: 1,
        label: 'Ingresá el código que te envió el banco.',
        field_ref: 'otp-field',
      },
    });
    assert.equal('challenge' in operator, false);

    const question = shopperStatus({
      phase: 'needs_shopper',
      challenge: {
        id: 'q-1',
        kind: 'question',
        audience: 'shopper',
        expires_at: 2,
        label: '¿En qué sucursal retirás?',
        field_ref: 'pickup_branch',
        fieldRef: 'pickup_branch',
        options: [{ label: 'Caballito', value: 'caballito' }],
      },
    });
    const challenge = question.challenge as Record<string, unknown>;
    assert.equal(challenge.kind, 'question');
    assert.equal(challenge.audience, 'shopper');
    assert.equal(challenge.id, 'q-1');
    assert.equal('field_ref' in challenge, false);
    assert.equal('fieldRef' in challenge, false);
    assert.equal(challenge.label, '¿En qué sucursal retirás?');
  });
});
