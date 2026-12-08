import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * Account screen copy on the operator console. Pure: no route, no browser.
 */

describe('account screen button', () => {
  it('labels and disables Ver pantalla for a free, busy, or paused account', async () => {
    const { accountScreenButton } = await import('../admin/account-screen.ts');
    assert.deepEqual(accountScreenButton('free', false), { label: 'Ver pantalla', disabled: false });
    assert.deepEqual(accountScreenButton('busy', false), { label: 'Ver pantalla', disabled: true });
    assert.deepEqual(accountScreenButton('paused', false), { label: 'Ver pantalla', disabled: false });
    assert.deepEqual(accountScreenButton('off', false), { label: 'Ver pantalla', disabled: true });
  });

  it('switches an open screen to Cerrar pantalla', async () => {
    const { accountScreenButton } = await import('../admin/account-screen.ts');
    assert.deepEqual(accountScreenButton('free', true), { label: 'Cerrar pantalla', disabled: false });
    assert.deepEqual(accountScreenButton('paused', true), { label: 'Cerrar pantalla', disabled: false });
    assert.deepEqual(accountScreenButton('busy', true), { label: 'Cerrar pantalla', disabled: false });
  });
});

describe('account session badge', () => {
  it('names in, out, and unknown', async () => {
    const { accountSessionBadge } = await import('../admin/account-screen.ts');
    assert.equal(accountSessionBadge('in'), 'Sesión de Coto: iniciada');
    assert.equal(accountSessionBadge('out'), 'Sesión de Coto: no iniciada');
    assert.equal(accountSessionBadge('unknown'), 'Sesión de Coto: desconocida');
  });
});

describe('account screen refusal', () => {
  it('uses the Spanish lock sentence for 409 only', async () => {
    const { accountScreenRefusal } = await import('../admin/account-screen.ts');
    assert.equal(accountScreenRefusal(409), 'La cuenta está ocupada.');
    assert.equal(accountScreenRefusal(503), null);
    assert.equal(accountScreenRefusal(200), null);
  });
});
