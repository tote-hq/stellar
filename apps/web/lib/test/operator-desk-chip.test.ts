import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * Desk chip from the job phase. Copy only: no route, no browser.
 */

describe('desk chip from phase', () => {
  it('names login, delivery and shop as Comprando plus the phase', async () => {
    const { phaseChip } = await import('../admin/operator-desk.ts');
    assert.equal(phaseChip('login'), 'Comprando · login');
    assert.equal(phaseChip('delivery'), 'Comprando · delivery');
    assert.equal(phaseChip('shop'), 'Comprando · shop');
  });

  it('says Esperando al operador when the phase is needs_human', async () => {
    const { phaseChip } = await import('../admin/operator-desk.ts');
    assert.equal(phaseChip('needs_human'), 'Esperando al operador');
  });

  it('says Pagando only for the payment phase', async () => {
    const { phaseChip } = await import('../admin/operator-desk.ts');
    assert.equal(phaseChip('payment'), 'Pagando');
  });

  it('says En cola when the phase is queued', async () => {
    const { phaseChip } = await import('../admin/operator-desk.ts');
    assert.equal(phaseChip('queued'), 'En cola');
  });
});
