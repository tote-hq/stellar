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

describe('account session line', () => {
  const now = 10 * 3_600_000;
  const closed = { open: false, session: 'unknown' as const, since: null };

  it('LS-07 shows the last state and its age on a closed screen', async () => {
    const { accountSessionLine } = await import('../admin/account-screen.ts');
    const at = (ms: number, session: 'in' | 'out' = 'in') => ({ ...closed, last: { session, at: now - ms } });
    assert.equal(accountSessionLine(at(5 * 60_000), now), 'Sesión de Coto: iniciada (hace 5 min)');
    assert.equal(accountSessionLine(at(2 * 3_600_000, 'out'), now), 'Sesión de Coto: no iniciada (hace 2 h)');
    assert.equal(accountSessionLine(at(0), now), 'Sesión de Coto: iniciada (hace menos de 1 min)');
    assert.equal(accountSessionLine(at(-60_000), now), 'Sesión de Coto: iniciada (hace menos de 1 min)');
  });

  it('LS-07 shows the live state on an open screen and unknown with nothing to show', async () => {
    const { accountSessionLine } = await import('../admin/account-screen.ts');
    const open = { open: true, session: 'out' as const, since: 1, last: { session: 'in' as const, at: now } };
    assert.equal(accountSessionLine(open, now), 'Sesión de Coto: no iniciada');
    assert.equal(accountSessionLine(closed, now), 'Sesión de Coto: desconocida');
    assert.equal(accountSessionLine(undefined, now), 'Sesión de Coto: desconocida');
  });

  it('LS-06 keeps only a valid last, and only on a closed screen', async () => {
    const { accountSessionSnap } = await import('../admin/account-screen.ts');
    assert.deepEqual(accountSessionSnap({ ...closed, last: { session: 'in', at: 5, cookie: 'x' } }), {
      ...closed,
      last: { session: 'in', at: 5 },
    });
    for (const last of [null, 'in', { session: 'unknown', at: 5 }, { session: 'in', at: '5' }, { session: 'in' }]) {
      assert.deepEqual(accountSessionSnap({ ...closed, last }), closed);
    }
    const open = { open: true, session: 'in', since: 1 };
    assert.deepEqual(accountSessionSnap({ ...open, last: { session: 'out', at: 5 } }), open);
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
