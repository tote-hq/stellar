import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { controlView } from '../admin/control-view.ts';

describe('admin control view', () => {
  it('gives the agent badge, tone and an enabled Tomar control button', () => {
    const view = controlView({ control: 'agent', phase: 'shop' }, false);
    assert.equal(view.badge, 'Controla: Agente');
    assert.equal(view.tone, 'agent');
    assert.equal(view.note, null);
    const take = view.buttons.find((button) => button.label === 'Tomar control');
    assert.ok(take);
    assert.equal(take.enabled, true);
    assert.equal(take.testId, 'admin-take-control');
  });

  it('gives the operator badge and enables hand-back in needs_human', () => {
    const view = controlView({ control: 'human', phase: 'needs_human' }, false);
    assert.equal(view.badge, 'Controla: Operador');
    assert.equal(view.tone, 'human');
    const hand = view.buttons.find((button) => button.label === 'Devolver al agente');
    assert.ok(hand);
    assert.equal(hand.enabled, true);
    assert.equal(hand.testId, 'admin-hand-back');
  });

  it('lets another admin take control in needs_human and says only the holder uses the screen', () => {
    const view = controlView({ control: 'human', phase: 'needs_human' }, false);
    const take = view.buttons.find((button) => button.label === 'Tomar control');
    assert.ok(take);
    assert.equal(take.enabled, true);
    assert.equal(view.note, 'Pueden mirar varias personas. Solo quien tomó el control usa la pantalla.');
  });

  it('gives no purchase and no buttons when control is null', () => {
    const view = controlView({ control: null, phase: null }, false);
    assert.equal(view.badge, 'Sin compra en curso');
    assert.equal(view.tone, null);
    assert.equal(view.note, null);
    assert.deepEqual(view.buttons, []);
  });

  it('pending disables both buttons and shows the changing note', () => {
    for (const control of ['agent', 'human'] as const) {
      const view = controlView({ control, phase: 'needs_human' }, true);
      assert.equal(view.note, 'Cambiando el control…');
      assert.equal(view.buttons.length, 2);
      for (const button of view.buttons) assert.equal(button.enabled, false);
    }
  });

  it('says the job waits for the shopper in needs_shopper, with nothing to click', () => {
    const view = controlView({ control: 'human', phase: 'needs_shopper' }, false);
    assert.equal(view.badge, 'Espera al cliente');
    assert.equal(view.tone, null);
    assert.match(view.note ?? '', /cliente tiene que responder/);
    assert.equal(view.buttons.length, 2);
    for (const button of view.buttons) assert.equal(button.enabled, false);
    const pending = controlView({ control: 'human', phase: 'needs_shopper' }, true);
    assert.equal(pending.note, 'Cambiando el control…');
    for (const button of pending.buttons) assert.equal(button.enabled, false);
  });

  it('human outside needs_human disables Devolver al agente', () => {
    const view = controlView({ control: 'human', phase: 'shop' }, false);
    const hand = view.buttons.find((button) => button.label === 'Devolver al agente');
    assert.ok(hand);
    assert.equal(hand.enabled, false);
    const take = view.buttons.find((button) => button.label === 'Tomar control');
    assert.ok(take);
    assert.equal(take.enabled, false);
    assert.equal(view.note, null);
  });

  it('the order page polls control, paints the badge and buttons, and keeps Continuar', () => {
    const page = readFileSync(new URL('../../app/admin-portal/orders/[id]/page.tsx', import.meta.url), 'utf8');
    assert.match(page, /data-testid="admin-control-badge"/);
    assert.match(page, /data-testid="admin-take-control"/);
    assert.match(page, /data-testid="admin-hand-back"/);
    assert.match(page, /\/control/);
    assert.match(page, /setInterval\([\s\S]*?,\s*2000\)/);
    assert.match(page, /return \(\) => \{[\s\S]*clearInterval/);
    assert.match(page, /Continuar/);
    const badgeAt = page.indexOf('admin-control-badge');
    const frameAt = page.indexOf('admin-coto-viewer');
    assert.ok(badgeAt >= 0 && frameAt > badgeAt);
  });
});
