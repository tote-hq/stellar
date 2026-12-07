import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CHECKOUT_PATHS, validateCheckout as validateCheckoutRow } from '../../../../scripts/checkout-row.mjs';
import { checkoutConfig, validateCheckout } from '../config.ts';

/**
 * coto.operator_wait_minutes. Missing or invalid reads as 30.
 * An integer outside 5..60 is clamped on read and refused on write.
 */

const base = { coto: { mode: 'operator' as const } };

describe('checkout operator wait', () => {
  it('a missing field gives 30', () => {
    assert.equal(checkoutConfig({ checkout: base }).coto.operatorWaitMinutes, 30);
    assert.equal(checkoutConfig({}).coto.operatorWaitMinutes, 30);
  });

  it('4 gives 5, 61 gives 60, abc gives 30, and 45 gives 45', () => {
    const read = (operator_wait_minutes: unknown) =>
      checkoutConfig({ checkout: { coto: { mode: 'operator', operator_wait_minutes } } }).coto.operatorWaitMinutes;
    assert.equal(read(4), 5);
    assert.equal(read(61), 60);
    assert.equal(read('abc'), 30);
    assert.equal(read(45), 45);
  });

  it('the CLI path accepts 45 and refuses 3 and 90', () => {
    assert.equal(CHECKOUT_PATHS.has('coto.operator_wait_minutes'), true);
    const row = { coto: { mode: 'operator', operator_wait_minutes: 45 } };
    assert.equal(validateCheckout(row).ok, true);
    assert.equal(validateCheckoutRow(row).ok, true);
    assert.equal(validateCheckout({ coto: { mode: 'operator', operator_wait_minutes: 3 } }).ok, false);
    assert.equal(validateCheckout({ coto: { mode: 'operator', operator_wait_minutes: 90 } }).ok, false);
    assert.equal(validateCheckoutRow({ coto: { mode: 'operator', operator_wait_minutes: 3 } }).ok, false);
    assert.equal(validateCheckoutRow({ coto: { mode: 'operator', operator_wait_minutes: 90 } }).ok, false);
  });
});
