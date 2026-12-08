import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  accountPageBadge,
  accountPageButton,
  accountPageRows,
  viewerHeight,
  VIEWER_ASPECT,
} from '../admin/account-page.ts';
import type { AccountView } from '../admin/operator-desk.ts';

function account(overrides: Partial<AccountView> & Pick<AccountView, 'id' | 'status'>): AccountView {
  return {
    chain: 'coto',
    currentOrder: null,
    lockedAt: null,
    pausedReason: null,
    ...overrides,
  };
}

describe('account page header', () => {
  it('names a free account without an order or a lock age', () => {
    const rows = accountPageRows({
      account: account({ id: 'coto-1', status: 'free' }),
      session: 'out',
      now: 1_000_000,
      control: null,
    });
    assert.equal(rows.find((row) => row.label === 'Cuenta')?.value, 'Coto 1');
    assert.equal(rows.find((row) => row.label === 'Cadena')?.value, 'Coto');
    assert.equal(rows.find((row) => row.label === 'Estado')?.value, 'Libre');
    assert.equal(rows.find((row) => row.label === 'Pedido'), undefined);
    assert.equal(rows.find((row) => row.label === 'Lock'), undefined);
    assert.equal(rows.find((row) => row.label === 'Sesión')?.value, 'Sesión de Coto: no iniciada');
    assert.equal(rows.find((row) => row.label === 'Control')?.value, 'Sin compra en curso');
  });

  it('names a busy account with its order and lock minutes', () => {
    const now = 1_000_000;
    const rows = accountPageRows({
      account: account({
        id: 'coto-1',
        status: 'busy',
        currentOrder: 'abcdef999',
        lockedAt: now - 5 * 60_000,
      }),
      session: 'in',
      now,
      control: 'agent',
      phase: 'payment',
    });
    assert.equal(rows.find((row) => row.label === 'Estado')?.value, 'Ocupada');
    assert.equal(rows.find((row) => row.label === 'Pedido')?.value, '#abcdef');
    assert.equal(rows.find((row) => row.label === 'Lock')?.value, '5 min');
    assert.equal(rows.find((row) => row.label === 'Control')?.value, 'Controla: Agente');
  });

  it('names a paused account without a lock age', () => {
    const rows = accountPageRows({
      account: account({
        id: 'dia-2',
        chain: 'dia',
        status: 'paused',
        pausedReason: 'unknown_outcome',
      }),
      session: 'unknown',
      now: 1_000_000,
    });
    assert.equal(rows.find((row) => row.label === 'Cuenta')?.value, 'Día 2');
    assert.equal(rows.find((row) => row.label === 'Cadena')?.value, 'Día');
    assert.equal(rows.find((row) => row.label === 'Estado')?.value, 'Pausada');
    assert.equal(rows.find((row) => row.label === 'Pedido'), undefined);
    assert.equal(rows.find((row) => row.label === 'Lock'), undefined);
    assert.equal(rows.find((row) => row.label === 'Sesión')?.value, 'Sesión de Coto: desconocida');
  });
});

describe('account page badge', () => {
  it('names in, out, and unknown', () => {
    assert.equal(accountPageBadge('in'), 'Sesión de Coto: iniciada');
    assert.equal(accountPageBadge('out'), 'Sesión de Coto: no iniciada');
    assert.equal(accountPageBadge('unknown'), 'Sesión de Coto: desconocida');
  });
});

describe('account page button', () => {
  it('opens a free or paused account and refuses open while busy', () => {
    assert.deepEqual(accountPageButton('free', false), { label: 'Abrir pantalla', disabled: false });
    assert.deepEqual(accountPageButton('paused', false), { label: 'Abrir pantalla', disabled: false });
    assert.deepEqual(accountPageButton('busy', false), { label: 'Abrir pantalla', disabled: true });
    assert.deepEqual(accountPageButton('off', false), { label: 'Abrir pantalla', disabled: true });
  });

  it('closes a screen that is already open, including a busy account', () => {
    assert.deepEqual(accountPageButton('free', true), { label: 'Cerrar pantalla', disabled: false });
    assert.deepEqual(accountPageButton('busy', true), { label: 'Cerrar pantalla', disabled: false });
    assert.deepEqual(accountPageButton('paused', true), { label: 'Cerrar pantalla', disabled: false });
  });
});

describe('account page viewer height', () => {
  it('is at least 900 on desktop widths and keeps 16:10', () => {
    assert.ok(viewerHeight(1024) >= 900);
    assert.ok(viewerHeight(1440) >= 900);
    assert.equal(viewerHeight(1600), 1000);
    assert.equal(viewerHeight(1600) / 1600, VIEWER_ASPECT);
    assert.equal(viewerHeight(1920) / 1920, VIEWER_ASPECT);
  });

  it('keeps the ratio below desktop and stays under 900', () => {
    assert.equal(viewerHeight(390), Math.round(390 * VIEWER_ASPECT));
    assert.ok(viewerHeight(390) < 900);
  });
});

describe('account page sources', () => {
  it('the console no longer imports the viewer connect code and links to the account page', () => {
    const consolePage = readFileSync(new URL('../../app/admin-portal/console/page.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(consolePage, /viewer-connect/);
    assert.match(consolePage, /Ver pantalla/);
    assert.match(consolePage, /\/console\/accounts\//);
    assert.doesNotMatch(consolePage, /admin-coto-viewer/);
    const page = readFileSync(new URL('../../app/admin-portal/console/accounts/[id]/page.tsx', import.meta.url), 'utf8');
    assert.match(page, /viewer-connect/);
    assert.match(page, /setInterval\(load, 2000\)/);
  });
});
