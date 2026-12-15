import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * OC-01…OC-08 and AP-01…AP-04. Copy only: no route, no browser.
 * expires_at is epoch milliseconds, the unit coto_real.py writes.
 */

describe('operator console copy', () => {
  it('OC-01 shortOrderId keeps the first six characters', async () => {
    const { shortOrderId } = await import('../admin/operator-console.ts');
    assert.equal(shortOrderId('d734e471aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), '#d734e4');
  });

  it('OC-02 names a Coto account and a Día account', async () => {
    const { accountName } = await import('../admin/operator-console.ts');
    assert.equal(accountName('coto-1'), 'Coto 1');
    assert.equal(accountName('dia-1'), 'Día 1');
  });

  it('OC-03 describes a lock, a free account and a pause without the raw reason', async () => {
    const { accountDetail } = await import('../admin/operator-console.ts');
    const now = 1_700_000_000_000;
    const orderId = 'ab12cd' + '0'.repeat(58);
    const busy = accountDetail(
      {
        id: 'coto-1',
        chain: 'coto',
        status: 'busy',
        currentOrder: orderId,
        lockedAt: now - 2 * 60_000,
        pausedReason: null,
      },
      now,
    );
    assert.equal(busy, 'Comprando #ab12cd · lock desde hace 2 min');
    assert.equal(
      accountDetail(
        { id: 'dia-1', chain: 'dia', status: 'free', currentOrder: null, lockedAt: null, pausedReason: null },
        now,
      ),
      'Lista para el próximo pedido',
    );
    const paused = accountDetail(
      {
        id: 'coto-3',
        chain: 'coto',
        status: 'paused',
        currentOrder: null,
        lockedAt: null,
        pausedReason: 'unknown_outcome',
      },
      now,
    );
    assert.match(paused, /Resultado desconocido/);
    assert.equal(paused.includes('unknown_outcome'), false);
    const other = accountDetail(
      {
        id: 'coto-3',
        chain: 'coto',
        status: 'paused',
        currentOrder: null,
        lockedAt: null,
        pausedReason: 'captcha_stuck',
      },
      now,
    );
    assert.equal(other, 'Pausada');
    assert.equal(other.includes('captcha_stuck'), false);
  });

  it('OC-05 names a challenge by kind', async () => {
    const { challengeTitle } = await import('../admin/operator-console.ts');
    assert.equal(
      challengeTitle({ orderId: 'ab12cd' + 'f'.repeat(58), chain: 'coto', kind: 'otp' }),
      '#ab12cd · Coto · código por SMS',
    );
    assert.match(challengeTitle({ orderId: 'aa', chain: 'coto', kind: 'bank_push' }), /aprobación en la app del banco/);
    assert.match(challengeTitle({ orderId: 'aa', chain: 'coto', kind: 'captcha' }), /CAPTCHA/);
    assert.match(challengeTitle({ orderId: 'aa', chain: 'coto', kind: 'card' }), /tarjeta/);
    assert.match(challengeTitle({ orderId: 'aa', chain: 'coto', kind: 'unknown' }), /otra verificación/);
  });

  it('OC-06 formats the countdown in minutes and seconds', async () => {
    const { expiryText } = await import('../admin/operator-console.ts');
    const now = 1_700_000_000_000;
    assert.equal(expiryText(now + 192_000, now), 'Vence 3:12');
    assert.equal(expiryText(now - 1000, now), 'Vencido');
  });

  it('OC-07 lists the paying account before the queue', async () => {
    const { orderRows } = await import('../admin/operator-console.ts');
    const orderId = 'ab12cd' + '1'.repeat(58);
    const rows = orderRows(
      [
        {
          id: 'coto-1',
          chain: 'coto',
          status: 'busy',
          currentOrder: orderId,
          lockedAt: 1,
          pausedReason: null,
        },
      ],
      [{ accountId: 'coto-1', kind: 'otp' }],
      [
        { chain: 'coto', orderId: 'q1' + '2'.repeat(62), position: 1 },
        { chain: 'coto', orderId: 'q2' + '3'.repeat(62), position: 2 },
      ],
    );
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.chip, 'Pagando');
    assert.equal(rows[0]?.detail, 'Coto 1 · esperando código');
    assert.equal(rows[1]?.chip, 'En cola');
    assert.match(rows[1]?.detail ?? '', /Posición 1/);
    assert.match(rows[2]?.detail ?? '', /Posición 2/);
  });

  it('OC-08 uses the Spanish mode word and never the raw reason code', async () => {
    const { modeChipText } = await import('../admin/operator-console.ts');
    assert.equal(modeChipText({ mode: 'mock' }), 'simulado');
    const withReason = modeChipText({ mode: 'operator', reason: 'no_operator_account' });
    assert.equal(withReason, 'operador · sin cuenta libre');
    assert.equal(withReason.includes('no_operator_account'), false);
    assert.equal(withReason.includes('operator'), false);
  });

  it('AH-01 a missing mode does not read as off', async () => {
    const { modeChipText } = await import('../admin/operator-console.ts');
    assert.equal(modeChipText(undefined), 'sin datos');
    assert.equal(modeChipText({ mode: 'off' }), 'apagado');
  });
});

describe('Pedidos desk copy', () => {
  it('AP-01 names each note kind, and an unknown kind is a neutral Aviso', async () => {
    const { noteKindChip } = await import('../admin/desk.ts');
    assert.equal(noteKindChip('needs_human').word, 'Necesita una persona');
    assert.equal(noteKindChip('needs_human').tone, 'warn');
    assert.equal(noteKindChip('needs_shopper').word, 'Espera al cliente');
    assert.equal(noteKindChip('needs_shopper').tone, 'neutral');
    assert.equal(noteKindChip('missing_card').word, 'Falta tarjeta');
    assert.equal(noteKindChip('placed').word, 'Hecho');
    assert.equal(noteKindChip('placed').tone, 'ok');
    assert.equal(noteKindChip('failed').word, 'No se completó');
    assert.equal(noteKindChip('something-else').word, 'Aviso');
    assert.equal(noteKindChip('something-else').tone, 'neutral');
  });

  it('AP-02 shortens a wallet and leaves a missing one as an em dash', async () => {
    const { shortWallet } = await import('../admin/desk.ts');
    const address = `GABC${'x'.repeat(48)}WXYZ`;
    assert.equal(shortWallet(address), 'GABC…WXYZ');
    assert.equal(shortWallet(null), '—');
  });

  it('AP-03 phrases the age of a note', async () => {
    const { relativeAge } = await import('../admin/desk.ts');
    const now = 1_700_000_000_000;
    assert.equal(relativeAge(now - 30_000, now), 'hace un momento');
    assert.equal(relativeAge(now - 5 * 60_000, now), 'hace 5 min');
    assert.equal(relativeAge(now - 3 * 60 * 60_000, now), 'hace 3 h');
  });

  it('AP-04 keeps two notes for one order and hides a read note from Sin atender', async () => {
    const { visibleNotes } = await import('../admin/desk.ts');
    const notes = [
      { id: '1', orderId: 'aa', readAt: null },
      { id: '2', orderId: 'aa', readAt: null },
      { id: '3', orderId: 'bb', readAt: '2026-01-01T00:00:00.000Z' },
    ];
    assert.equal(visibleNotes(notes, 'all').length, 3);
    const open = visibleNotes(notes, 'open');
    assert.equal(open.length, 2);
    assert.equal(open.filter((note) => note.orderId === 'aa').length, 2);
  });
});
