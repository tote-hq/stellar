import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { homeMinimumCopy } from '../checkout/minimums.ts';
import {
  checkoutConfig,
  derivedCheckoutValue,
  getConfig,
  validateCheckout,
  writeCheckoutField,
  __setConfigForTests,
} from '../config.ts';
import { resetDb, type Sql } from '../db.ts';

const env = process.env as Record<string, string | undefined>;
delete env.DATABASE_URL;
delete env.DIRECT_URL;

const ZERO = { per_order_centavos: 0, daily_centavos: 0 };
const DIA_SENTENCE =
  'El envío a domicilio arranca en $ 12.000. Podés sumar productos o retirar en una sucursal.';
const COTO_SENTENCE =
  'El envío a domicilio arranca en $ 30.000. Podés sumar productos o retirar en una sucursal.';

const script = fileURLToPath(new URL('../../../../scripts/config.mjs', import.meta.url));

function between(source: string, start: string, end: string): string {
  const at = source.indexOf(start);
  assert.notEqual(at, -1, start);
  const until = source.indexOf(end, at + start.length);
  assert.notEqual(until, -1, end);
  return source.slice(at, until);
}

function refuseCheckout(raw: string) {
  return spawnSync(process.execPath, [script, 'set', 'checkout', raw], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: '', DIRECT_URL: '' },
  });
}

describe('home delivery minimum HM-01…HM-06 and HM-12', () => {
  after(() => {
    __setConfigForTests(null);
    resetDb();
  });

  it('HM-01 no checkout row keeps both floors and zero caps', () => {
    const row = checkoutConfig({});
    assert.equal(row.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(row.coto.homeMinimumCentavos, 3_000_000);
    assert.deepEqual(row.caps.dia, ZERO);
    assert.deepEqual(row.caps.coto, ZERO);
  });

  it('HM-02 a coto-only row keeps the floors and derives Día from the old keys', () => {
    const row = checkoutConfig({ checkout: { coto: { mode: 'operator' } } });
    assert.equal(row.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(row.coto.homeMinimumCentavos, 3_000_000);
    assert.equal(row.coto.mode, 'operator');
    assert.equal(row.dia.mode, 'dry_run');
    assert.equal(row.dia.reason, undefined);
    assert.deepEqual(row.caps.dia, ZERO);
    assert.deepEqual(row.caps.coto, ZERO);

    const fromOldKey = checkoutConfig({
      checkout: { coto: { mode: 'operator' } },
      manual_checkout_enabled: true,
    });
    assert.equal(fromOldKey.dia.mode, 'self');
    assert.equal(fromOldKey.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(fromOldKey.coto.homeMinimumCentavos, 3_000_000);
  });

  it('HM-03 a stored floor on each chain leaves caps alone', () => {
    const row = checkoutConfig({
      checkout: {
        dia: { mode: 'operator', home_minimum_centavos: 2_000_000 },
        coto: { mode: 'mock', home_minimum_centavos: 4_000_000 },
        caps: {
          dia: { per_order_centavos: 10, daily_centavos: 20 },
          coto: { per_order_centavos: 30, daily_centavos: 40 },
        },
      },
    });
    assert.equal(row.dia.homeMinimumCentavos, 2_000_000);
    assert.equal(row.coto.homeMinimumCentavos, 4_000_000);
    assert.deepEqual(row.caps.dia, { per_order_centavos: 10, daily_centavos: 20 });
    assert.deepEqual(row.caps.coto, { per_order_centavos: 30, daily_centavos: 40 });
  });

  it('HM-04 a Coto floor of 0 is no floor, and an absent Día key stays the default', () => {
    const row = checkoutConfig({
      checkout: { coto: { mode: 'operator', home_minimum_centavos: 0 } },
    });
    assert.equal(row.coto.homeMinimumCentavos, 0);
    assert.equal(row.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(validateCheckout({ coto: { home_minimum_centavos: 0 } }).ok, true);
    assert.equal(validateCheckout({ dia: { home_minimum_centavos: 0 } }).ok, true);
  });

  it('HM-05 a bad floor cannot be written, and a stored bad floor does not drop or turn Día off', () => {
    const bad = [-1, 1.5, '1200000', null, Number.NaN];
    for (const value of bad) {
      assert.equal(validateCheckout({ dia: { home_minimum_centavos: value } }).ok, false);
      assert.equal(validateCheckout({ coto: { home_minimum_centavos: value } }).ok, false);
    }
    const stored = checkoutConfig({
      checkout: { dia: { mode: 'operator', home_minimum_centavos: -1 } },
    });
    assert.equal(stored.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(stored.dia.mode, 'operator');
    assert.equal(stored.dia.reason, undefined);

    const payloads = [
      '{"dia":{"home_minimum_centavos":-1}}',
      '{"coto":{"home_minimum_centavos":1.5}}',
      '{"dia":{"home_minimum_centavos":"1200000"}}',
      '{"coto":{"home_minimum_centavos":null}}',
      '{"dia":{"home_minimum_centavos":null}}',
    ];
    for (const raw of payloads) {
      const ran = refuseCheckout(raw);
      assert.equal(ran.status, 2, raw);
      assert.match(ran.stderr, /home_minimum_centavos must be a non-negative integer/);
    }
    const ts = readFileSync(fileURLToPath(new URL('../config.ts', import.meta.url)), 'utf8');
    // The floor rule moved to checkout-row.mjs; config.mjs imports it.
    const mjs = readFileSync(fileURLToPath(new URL('../../../../scripts/checkout-row.mjs', import.meta.url)), 'utf8');
    for (const source of [ts, mjs]) {
      const floor = between(source, 'function isHomeFloor', 'function ');
      assert.match(floor, /Number\.isSafeInteger/);
      assert.match(floor, /value >= 0/);
    }
  });

  it('HM-06 a floor write and a cap write do not disturb the other fields', async () => {
    const queries: { text: string; values: unknown[] }[] = [];
    const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: strings.join('?'), values });
      return Promise.resolve([]);
    };
    (sql as { json?: (value: unknown) => unknown }).json = (value: unknown) => value;
    resetDb(sql as unknown as Sql);
    __setConfigForTests({
      checkout: {
        dia: { mode: 'operator', flow: 'guided' },
        coto: { mode: 'mock' },
        caps: {
          dia: { per_order_centavos: 10, daily_centavos: 20 },
          coto: { per_order_centavos: 30, daily_centavos: 40 },
        },
      },
    });

    await writeCheckoutField('coto.home_minimum_centavos', 3_500_000);
    const afterFloor = checkoutConfig(await getConfig());
    assert.equal(afterFloor.coto.homeMinimumCentavos, 3_500_000);
    assert.equal(afterFloor.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(afterFloor.dia.mode, 'operator');
    assert.equal(afterFloor.dia.flow, 'guided');
    assert.equal(afterFloor.coto.mode, 'mock');
    assert.deepEqual(afterFloor.caps.dia, { per_order_centavos: 10, daily_centavos: 20 });
    assert.deepEqual(afterFloor.caps.coto, { per_order_centavos: 30, daily_centavos: 40 });

    await writeCheckoutField('caps.coto.per_order_centavos', 100);
    const afterCap = checkoutConfig(await getConfig());
    assert.equal(afterCap.coto.homeMinimumCentavos, 3_500_000);
    assert.equal(afterCap.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(afterCap.caps.coto.per_order_centavos, 100);
    assert.equal(afterCap.caps.coto.daily_centavos, 40);
    assert.deepEqual(afterCap.caps.dia, { per_order_centavos: 10, daily_centavos: 20 });
    assert.equal(afterCap.dia.mode, 'operator');
    assert.equal(afterCap.coto.mode, 'mock');

    queries.length = 0;
    __setConfigForTests({ manual_checkout_enabled: true, manual_checkout_flow: 'viewer' });
    await writeCheckoutField('dia.flow', 'guided');
    const inserted = queries[0]?.values[0];
    assert.equal(JSON.stringify(inserted).includes('home_minimum_centavos'), false);
    const stored = (await getConfig()).checkout;
    assert.equal(JSON.stringify(stored).includes('home_minimum_centavos'), false);
    const read = checkoutConfig(await getConfig());
    assert.equal(read.dia.homeMinimumCentavos, 1_200_000);
    assert.equal(read.coto.homeMinimumCentavos, 3_000_000);
    assert.equal(read.dia.flow, 'guided');
    assert.equal(read.dia.mode, 'self');

    const ts = readFileSync(fileURLToPath(new URL('../config.ts', import.meta.url)), 'utf8');
    const mjs = readFileSync(fileURLToPath(new URL('../../../../scripts/checkout-row.mjs', import.meta.url)), 'utf8');
    assert.equal(between(ts, 'function derivedCheckoutValue', 'function validateCheckout').includes('home_minimum'), false);
    assert.equal(between(mjs, 'function derivedCheckout', 'function applyPath').includes('home_minimum'), false);
    assert.equal(validateCheckout(derivedCheckoutValue({})).ok, true);
  });

  it('HM-12 homeMinimumCopy keeps the two sentences and does not round a fractional peso', () => {
    assert.equal(homeMinimumCopy(1_200_000), DIA_SENTENCE);
    assert.equal(homeMinimumCopy(3_000_000), COTO_SENTENCE);
    assert.equal(
      homeMinimumCopy(500_000),
      'El envío a domicilio arranca en $ 5.000. Podés sumar productos o retirar en una sucursal.',
    );
    assert.equal(
      homeMinimumCopy(500_050),
      'El envío a domicilio arranca en $ 5.000,50. Podés sumar productos o retirar en una sucursal.',
    );
  });
});
