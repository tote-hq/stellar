import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { challengeScreen } from '../checkout/challenge-screen.ts';
import { shopperCopy } from '../checkout/coto-real.ts';

describe('shopper checkout screens', () => {
  it('UI-01 maps an operator shop phase to progress', () => {
    const screen = challengeScreen({
      fulfillmentMode: 'operator',
      stage: 'shopping',
      phase: 'shop',
    });
    assert.equal(screen.id, 'progress');
  });

  it('UI-02 maps a status awaiting approval to approve', () => {
    const screen = challengeScreen({
      stage: 'quoted',
      awaitingApproval: true,
      approvedCentavos: 180_000,
    });
    assert.equal(screen.id, 'approve');
  });

  it('UI-03 maps a total-change question to question and shows both amounts', () => {
    const screen = challengeScreen({
      fulfillmentMode: 'operator',
      stage: 'shopping',
      phase: 'needs_shopper',
      challenge: {
        kind: 'question',
        audience: 'shopper',
        label: 'El monto en la tienda es 120000 y el monto aprobado es 100000.',
        storeCentavos: 120_000,
        approvedCentavos: 100_000,
      },
    });
    assert.equal(screen.id, 'question');
    assert.equal(screen.storeCentavos, 120_000);
    assert.equal(screen.approvedCentavos, 100_000);
  });

  it('UI-04 maps an operator queue to op_queue with the position', () => {
    const screen = challengeScreen({
      fulfillmentMode: 'operator',
      stage: 'shopping',
      phase: 'queued',
      queuePosition: 2,
    });
    assert.equal(screen.id, 'op_queue');
    assert.equal(screen.queuePosition, 2);
  });

  it('UI-05 keeps an operator challenge on progress, never a code, CAPTCHA or viewer', () => {
    for (const kind of ['otp', 'captcha', 'card', 'bank_push', 'unknown']) {
      const screen = challengeScreen({
        fulfillmentMode: 'operator',
        stage: 'shopping',
        phase: 'needs_human',
        challenge: {
          kind,
          audience: 'operator',
          label: 'Ingresá el código que te envió el banco.',
        },
      });
      assert.equal(screen.id, 'progress');
      const text = JSON.stringify(screen);
      assert.equal(text.includes('captcha'), false, kind);
      assert.equal(text.includes('viewer'), false, kind);
      assert.equal(text.includes('código'), false, kind);
      assert.equal('label' in screen, false);
    }
  });

  it('UI-06 maps an old needs_human status with no challenge to progress', () => {
    const screen = challengeScreen({
      stage: 'shopping',
      phase: 'needs_human',
    });
    assert.equal(screen.id, 'progress');
    assert.equal('challenge' in screen, false);
  });

  it('UI-07 maps a placed order whose charged total matches the approved one to done', () => {
    const screen = challengeScreen({
      stage: 'done',
      payment: 'placed',
      phase: 'placed',
      chargedTotalCentavos: 180_000,
      approvedCentavos: 180_000,
      storeOrderId: 'DIA-900',
    });
    assert.equal(screen.id, 'done');
    assert.equal(screen.coincide, true);
    assert.match(screen.line ?? '', /coincide/);
  });

  it('UI-08 maps each timeout refund to the shopperCopy line', () => {
    for (const code of ['needs_human_timeout', 'needs_shopper_timeout']) {
      const screen = challengeScreen({ stage: 'refunded', code });
      assert.equal(screen.id, 'refunded');
      assert.equal(screen.line, shopperCopy(code));
    }
  });
});
