import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { controlResultNote, controlView } from '../admin/control-view.ts';

// tote-hq/changuito-tasks#285 (OC-06): one button, for who drives now.
describe('admin control view', () => {
  it('offers Tomar control while the agent drives', () => {
    const view = controlView({ control: 'agent', phase: 'shop' }, false);
    assert.equal(view.badge, 'Controla: Agente');
    assert.equal(view.tone, 'agent');
    assert.equal(view.note, null);
    assert.deepEqual(view.button, { label: 'Tomar control', testId: 'admin-take-control', enabled: true });
  });

  it('offers the hand-back to the admin who has control', () => {
    const view = controlView({ control: 'human', phase: 'needs_human', mine: true }, false);
    assert.equal(view.badge, 'Tenés el control');
    assert.equal(view.tone, 'human');
    assert.match(view.note ?? '', /no hace nada hasta que se lo devuelvas/);
    assert.deepEqual(view.button, { label: 'Devolver al agente', testId: 'admin-hand-back', enabled: true });
  });

  it('offers Tomar control when another admin has it', () => {
    const view = controlView({ control: 'human', phase: 'needs_human', mine: false }, false);
    assert.equal(view.badge, 'Controla: Otro operador');
    assert.match(view.note ?? '', /tomá el control/);
    assert.deepEqual(view.button, { label: 'Tomar control', testId: 'admin-take-control', enabled: true });
  });

  it('says the agent asked for help when it stopped by itself', () => {
    for (const mine of [null, undefined]) {
      const view = controlView({ control: 'human', phase: 'needs_human', mine }, false);
      assert.equal(view.badge, 'El agente pidió ayuda');
      assert.equal(view.button?.testId, 'admin-hand-back');
      assert.equal(view.button?.enabled, true);
    }
  });

  it('gives no purchase and no button when control is null', () => {
    const view = controlView({ control: null, phase: null }, false);
    assert.equal(view.badge, 'Sin compra en curso');
    assert.equal(view.tone, null);
    assert.equal(view.note, null);
    assert.equal(view.button, null);
  });

  it('pending disables the button and shows the changing note', () => {
    for (const control of ['agent', 'human'] as const) {
      const view = controlView({ control, phase: 'needs_human', mine: true }, true);
      assert.equal(view.note, 'Cambiando el control…');
      assert.equal(view.button?.enabled, false);
    }
  });

  it('says the job waits for the shopper in needs_shopper, with nothing to click', () => {
    const view = controlView({ control: 'human', phase: 'needs_shopper' }, false);
    assert.equal(view.badge, 'Espera al cliente');
    assert.equal(view.tone, null);
    assert.match(view.note ?? '', /cliente tiene que responder/);
    assert.equal(view.button, null);
    assert.equal(controlView({ control: 'human', phase: 'needs_shopper' }, true).note, 'Cambiando el control…');
  });

  it('human outside needs_human is the agent stopping: the hand-back waits', () => {
    const view = controlView({ control: 'human', phase: 'shop', mine: true }, false);
    assert.equal(view.button?.testId, 'admin-hand-back');
    assert.equal(view.button?.enabled, false);
    assert.match(view.note ?? '', /frenando/);
  });

  it('every press has a result to read, and a rejection says why', () => {
    const notes = (['human', 'agent'] as const).flatMap((to) =>
      (['accepted', 'rejected', 'failed'] as const).map((result) => controlResultNote(to, result)));
    for (const note of notes) assert.ok(note.length > 0);
    assert.match(controlResultNote('human', 'rejected'), /está pagando/);
    assert.match(controlResultNote('agent', 'rejected'), /falta un código/);
    assert.notEqual(controlResultNote('human', 'accepted'), controlResultNote('human', 'rejected'));
  });

  it('the order page polls control, and neither page has a second button for the hand-back', () => {
    const page = readFileSync(new URL('../../app/admin-portal/orders/[id]/page.tsx', import.meta.url), 'utf8');
    const consolePage = readFileSync(new URL('../../app/admin-portal/console/page.tsx', import.meta.url), 'utf8');
    assert.match(page, /data-testid="admin-control-badge"/);
    assert.match(page, /data-testid="admin-control-result"/);
    assert.match(page, /\/control/);
    assert.match(page, /setInterval\([\s\S]*?,\s*2000\)/);
    assert.match(page, /return \(\) => \{[\s\S]*clearInterval/);
    for (const source of [page, consolePage]) {
      assert.doesNotMatch(source, /Continuar/);
      assert.doesNotMatch(source, /\/resume/);
    }
    assert.match(consolePage, /Abrir navegador/);
    const badgeAt = page.indexOf('admin-control-badge');
    const frameAt = page.indexOf('admin-coto-viewer');
    assert.ok(badgeAt >= 0 && frameAt > badgeAt);
  });
});
