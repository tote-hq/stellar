import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  derivedCheckout,
  mergeCheckoutField,
  validateCheckout,
} from '../../../../scripts/checkout-row.mjs';

/**
 * Field sets on the checkout row. A chain block that is not stored yet is
 * created with that chain's effective mode, and a block without a mode is
 * refused before the script talks to the database.
 */

const script = new URL('../../../../scripts/config.mjs', import.meta.url);
const dead = 'postgres://127.0.0.1:1/config_mjs_checkout_test';

describe('config.mjs checkout row', () => {
  it('CM-01 a missing Día block keeps the derived mode and the floor', () => {
    const next = mergeCheckoutField(
      { coto: { mode: 'operator' } },
      derivedCheckout({ sandbox_mock: true }),
      'dia.home_minimum_centavos',
      100000,
    );
    assert.deepEqual(next, {
      coto: { mode: 'operator' },
      dia: { mode: 'mock', home_minimum_centavos: 100000 },
    });
    assert.equal(validateCheckout(next).ok, true);
  });

  it('CM-02 setting dia.mode on a missing block stores that mode', () => {
    const next = mergeCheckoutField(
      { coto: { mode: 'operator' } },
      derivedCheckout({ sandbox_mock: true }),
      'dia.mode',
      'mock',
    );
    assert.deepEqual(next, { coto: { mode: 'operator' }, dia: { mode: 'mock' } });
  });

  it('CM-03 an existing Día block keeps its mode and flow', () => {
    const existing = {
      coto: { mode: 'operator' },
      dia: { mode: 'operator', flow: 'guided' },
    };
    const next = mergeCheckoutField(
      existing,
      derivedCheckout({ sandbox_mock: true }),
      'dia.home_minimum_centavos',
      100000,
    );
    assert.deepEqual(next.dia, { mode: 'operator', flow: 'guided', home_minimum_centavos: 100000 });
    assert.deepEqual(next.coto, { mode: 'operator' });
  });

  it('CM-04 no old keys keep dry_run for Día and off for Coto', () => {
    const derived = derivedCheckout({});
    const dia = mergeCheckoutField(undefined, derived, 'dia.home_minimum_centavos', 100000);
    assert.equal(dia.dia.mode, 'dry_run');
    assert.equal(dia.dia.home_minimum_centavos, 100000);
    const coto = mergeCheckoutField(undefined, derived, 'coto.home_minimum_centavos', 100000);
    assert.equal(coto.coto.mode, 'off');
    assert.equal(coto.coto.home_minimum_centavos, 100000);
  });

  it('CM-05 a chain block without mode is refused', () => {
    const dia = validateCheckout({ dia: { home_minimum_centavos: 1 } });
    const coto = validateCheckout({ coto: {} });
    assert.equal(dia.ok, false);
    assert.equal(coto.ok, false);
    assert.equal('error' in dia ? dia.error : '', 'checkout.dia.mode is required');
    assert.equal('error' in coto ? coto.error : '', 'checkout.coto.mode is required');
    assert.equal(validateCheckout({ coto: { mode: 'operator' } }).ok, true);
  });

  it('CM-06 a checkout object without mode exits 2 before the database', () => {
    const ran = spawnSync(
      process.execPath,
      [script.pathname, 'set', 'checkout', '{"dia":{"home_minimum_centavos":1}}'],
      {
        encoding: 'utf8',
        env: { ...process.env, DIRECT_URL: dead, DATABASE_URL: dead },
      },
    );
    assert.equal(ran.status, 2);
    assert.match(ran.stderr, /checkout\.dia\.mode is required/);
    assert.equal(ran.stderr.includes(dead), false);
  });

  it('CM-07 the config script does not update one path in place', () => {
    const src = readFileSync(script, 'utf8');
    assert.equal(src.includes('jsonb_set'), false);
  });
});
