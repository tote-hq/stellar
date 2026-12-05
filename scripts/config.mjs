/**
 * Read and flip the runtime switches in the `config` table (migration 0008).
 *
 *   npm run config                          every row, and what it means now
 *   npm run config -- get sandbox_mock
 *   npm run config -- set sandbox_mock true
 *   npm run config -- set sandbox_mock_fail false
 *   npm run config -- set turnstile_disabled true
 *   npm run config -- set chat_dual_compare true
 *   npm run config -- set chat_dual_checkout_demo true
 *   npm run config -- set manual_checkout_flow guided
 *   npm run config -- set usdc_source_guest circle
 *
 * Connects like scripts/db.mjs: the web app's env file loaded the way Next
 * does, DIRECT_URL or DATABASE_URL, and never prints either. The app caches
 * the table for 15 seconds (apps/web/lib/config.ts), so a flip lands within
 * that.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// @next/env is CommonJS: it has no named ESM exports, so it comes in whole.
import nextEnv from '@next/env';
import postgres from 'postgres';
import { CHECKOUT_PATHS, derivedCheckout, mergeCheckoutField, validateCheckout } from './checkout-row.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
nextEnv.loadEnvConfig(join(ROOT, 'apps', 'web'), true, { info: () => {}, error: () => {} });

/** What each known key does, so `set` can say what just changed. */
const KNOWN = {
  manual_checkout_enabled: (on) => on
    ? 'eligible card members receive an embedded manual checkout with a preparation fee'
    : 'new manual checkout admissions are disabled; existing sessions continue',
  sandbox_mock: (on) =>
    on
      ? 'new checkouts run on the in-process mock, even with SANDBOX_URL set'
      : 'new checkouts go to SANDBOX_URL, or are refunded when it is unset',
  sandbox_mock_fail: (on) =>
    on ? "the mock's card comes back declined (the refund path)" : 'the mock places the order (the settle path)',
  faucet_open_to_all: (on) =>
    on
      ? 'any wallet that is not banned can use the faucet'
      : 'the faucet answers only for a wallet row with faucet_allowed',
  turnstile_disabled: (on) =>
    on
      ? 'Cloudflare Turnstile is off: no widget, and APIs do not require a human token'
      : 'Turnstile follows the env keys (enforce, closed, or open)',
  chat_dual_compare: (on) =>
    on
      ? 'a Día basket shows the in-chat Día vs Coto card after the cart link'
      : 'the in-chat Día vs Coto card stays off',
  chat_dual_checkout_demo: (on) =>
    on
      ? 'after the Día vs Coto card, the chat can offer mock pay for the full Día basket and the matched Coto lines; Coto checkout still requires sandbox_mock'
      : 'Coto stays a catalog with no checkout, and the chat does not offer the dual mock pay cards',
};

/** String keys. Anything other than the listed values reads as the default. */
const STRING_KEYS = {
  manual_checkout_flow: (value) => {
    if (value === 'guided') return 'members see one checkout step at a time, then the remote browser';
    if (value === 'headless') return 'members see progress and a card form; the worker pays with no remote browser';
    return 'members see the remote browser checkout (also the reading when the value is missing or unknown)';
  },
  usdc_source_guest: (value) =>
    value === 'circle'
      ? 'guest balance line shows Circle testnet USDC; checkout still spends the mock token'
      : 'guest balance line shows the mock token (also the reading when the value is missing or unknown)',
  usdc_source_signed_in: (value) =>
    value === 'circle'
      ? 'signed-in balance line shows Circle testnet USDC; checkout still spends the mock token'
      : 'signed-in balance line shows the mock token (also the reading when the value is missing or unknown)',
};

const USDC_SOURCE_KEYS = new Set(['usdc_source_guest', 'usdc_source_signed_in']);

/** JSON object keys with a custom validator. */
const OBJECT_KEYS = {
  retailer_search: (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'retailer_search must be JSON like {"order":["dia","coto"],"enabled":{"dia":true,"coto":true}}' };
    }
    const order = value.order;
    const enabled = value.enabled;
    if (!Array.isArray(order) || order.length === 0 || !order.every((r) => r === 'dia' || r === 'coto')) {
      return { ok: false, error: 'retailer_search.order must be a non-empty array of "dia" | "coto"' };
    }
    if (!enabled || typeof enabled !== 'object' || typeof enabled.dia !== 'boolean' || typeof enabled.coto !== 'boolean') {
      return { ok: false, error: 'retailer_search.enabled must be { dia: boolean, coto: boolean }' };
    }
    if (enabled.dia === false) {
      return { ok: false, error: 'enabled.dia=false is rejected: Día is required to seed Solo Coto and compare' };
    }
    const describe = () =>
      `search order ${order.join(' → ')}; Día ${enabled.dia ? 'on' : 'off'}, Coto ${enabled.coto ? 'on' : 'off'}`;
    return { ok: true, describe };
  },
  checkout: (value) => {
    const check = validateCheckout(value);
    if (!check.ok) return check;
    return {
      ok: true,
      describe: () => 'checkout row; old keys are read only where this object leaves a field out',
    };
  },
};

function checkoutField(key) {
  if (key === 'checkout') return '';
  if (key.startsWith('checkout.')) return key.slice('checkout.'.length);
  return null;
}

/** Never the URL itself — only enough of it to tell one database from another. */
function where(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || 5432}`;
  } catch {
    return 'an unparseable database URL';
  }
}

const parse = (raw) => {
  if (raw === 'true' || raw === 'on' || raw === '1') return true;
  if (raw === 'false' || raw === 'off' || raw === '0') return false;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

const [earlyCmd = 'list', earlyKey, earlyRaw] = process.argv.slice(2);
if (earlyCmd === 'set' && earlyKey === 'checkout' && earlyRaw !== undefined) {
  const earlyCheck = validateCheckout(parse(earlyRaw));
  if (!earlyCheck.ok) {
    console.error(earlyCheck.error);
    process.exit(2);
  }
}

const url = process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('Set DIRECT_URL or DATABASE_URL for apps/web. Without a database every flag reads as off.');
  process.exit(1);
}
const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });

const describe = (key, value) => {
  if (OBJECT_KEYS[key]) {
    const check = OBJECT_KEYS[key](value);
    return check.ok ? `  → ${check.describe()}` : '';
  }
  if (STRING_KEYS[key]) return `  → ${STRING_KEYS[key](value)}`;
  return KNOWN[key] ? `  → ${KNOWN[key](value === true || value === 'true')}` : '';
};
const known = (key) => Boolean(KNOWN[key] || STRING_KEYS[key] || OBJECT_KEYS[key] || checkoutField(key) !== null);

const [cmd = 'list', key, raw] = process.argv.slice(2);
try {
  if (cmd === 'list') {
    const rows = await sql`select key, value, updated_at from config order by key`;
    if (!rows.length) console.log('(no rows: every flag reads as off)');
    for (const r of rows) {
      console.log(`${r.key} = ${JSON.stringify(r.value)}   (${r.updated_at.toISOString()})${describe(r.key, r.value)}`);
    }
  } else if (cmd === 'get' && key) {
    const [r] = await sql`select value from config where key = ${key}`;
    const missing = key === 'manual_checkout_flow'
      ? 'reads as viewer'
      : key === 'retailer_search'
        ? 'reads as Día→Coto, both on'
        : USDC_SOURCE_KEYS.has(key)
          ? 'reads as mock'
          : 'reads as off';
    console.log(r ? `${key} = ${JSON.stringify(r.value)}${describe(key, r.value)}` : `${key} is not set (${missing})`);
  } else if (cmd === 'set' && key && raw !== undefined) {
    if (!known(key)) console.warn(`note: ${key} is not a key the app reads (known: ${[...Object.keys(KNOWN), ...Object.keys(STRING_KEYS), ...Object.keys(OBJECT_KEYS)].join(', ')})`);
    const value = parse(raw);
    if (key === 'manual_checkout_flow' && !['viewer', 'guided', 'headless'].includes(value)) {
      console.error('manual_checkout_flow must be viewer, guided or headless');
      process.exitCode = 2;
    } else if (USDC_SOURCE_KEYS.has(key) && value !== 'mock' && value !== 'circle') {
      console.error(`${key} must be mock or circle`);
      process.exitCode = 2;
    } else if (checkoutField(key)) {
      const path = checkoutField(key);
      if (!CHECKOUT_PATHS.has(path)) {
        console.error(`checkout.${path} is not a checkout field`);
        process.exitCode = 2;
      } else {
        // A path update creates only the last key, and only when its parent
        // already exists, so a new chain block was printed and not stored.
        // Write the whole row, then print the row that was stored.
        const error = await sql.begin(async (tx) => {
          await tx`select value from config where key = 'checkout' for update`;
          const rows = await tx`select key, value from config`;
          const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));
          const next = mergeCheckoutField(values.checkout, derivedCheckout(values), path, value);
          const check = validateCheckout(next);
          if (!check.ok) return check.error;
          await tx`
            insert into config (key, value) values ('checkout', ${tx.json(next)})
            on conflict (key) do update set value = excluded.value`;
          return null;
        });
        if (error) {
          console.error(error);
          process.exitCode = 2;
        } else {
          const [stored] = await sql`select value from config where key = 'checkout'`;
          console.log(`checkout = ${JSON.stringify(stored.value)} on ${where(url)}`);
        }
      }
    } else if (OBJECT_KEYS[key]) {
      const check = OBJECT_KEYS[key](value);
      if (!check.ok) {
        console.error(check.error);
        process.exitCode = 2;
      } else {
        await sql`insert into config (key, value) values (${key}, ${sql.json(value)})
                  on conflict (key) do update set value = excluded.value`;
        console.log(`${key} = ${JSON.stringify(value)} on ${where(url)}${describe(key, value)}`);
      }
    } else {
      await sql`insert into config (key, value) values (${key}, ${sql.json(value)})
                on conflict (key) do update set value = excluded.value`;
      console.log(`${key} = ${JSON.stringify(value)} on ${where(url)}${describe(key, value)}`);
    }
  } else {
    console.error('usage: npm run config [-- list | get <key> | set <key> <value>]');
    process.exitCode = 2;
  }
} catch (err) {
  // SQLSTATE and message only; 42P01 means migration 0008 is not applied yet.
  console.error(`config failed on ${where(url)}: ${err.code ?? ''} ${err.message}`);
  if (err.code === '42P01') console.error('The config table does not exist: run npm run db:migrate first.');
  process.exitCode = 1;
} finally {
  await sql.end();
}
