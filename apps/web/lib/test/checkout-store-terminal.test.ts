import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkoutStore, recordTtlSeconds, type CheckoutRecord } from '../checkout/store.ts';

delete process.env.DATABASE_URL;

const base = { orderId: 'f9'.repeat(32), buyer: 'G', payment: 'unknown', resultCode: 'payment_unknown' } as CheckoutRecord;

describe('checkout store and a resolved order', () => {
  it('RU-04 a write with no outcome keeps the stored outcome and what describes it', async () => {
    const store = checkoutStore();
    await store.set({ ...base, outcome: 'settled', payment: 'placed', storeOrderId: '87654321', resultCode: undefined, operatorResolved: true });
    await store.set({ ...base });
    const rec = (await store.get(base.orderId))!;
    assert.deepEqual(
      [rec.outcome, rec.payment, rec.storeOrderId, rec.resultCode, rec.operatorResolved],
      ['settled', 'placed', '87654321', undefined, true],
    );
  });

  it('RU-05 an order held as unknown lives 30 days, any other one a day', () => {
    const day = 60 * 60 * 24;
    assert.equal(recordTtlSeconds({ checkoutKind: 'coto_real_v1', payment: 'unknown' }), 30 * day);
    assert.equal(recordTtlSeconds({ checkoutKind: 'coto_real_v1', payment: 'unknown', outcome: 'refunded' }), day);
    assert.equal(recordTtlSeconds({ payment: 'unknown' }), day);
    assert.equal(recordTtlSeconds({ payment: 'placed' }), day);
    assert.equal(recordTtlSeconds({}), day);
  });
});
