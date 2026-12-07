/**
 * Pure checkout-row helpers for scripts/config.mjs.
 *
 * No imports: a test can load this file without a database. config.mjs is the
 * one that connects, and it imports these functions.
 */

export const DIA_MODES = new Set(['off', 'mock', 'dry_run', 'self', 'operator']);
export const COTO_MODES = new Set(['off', 'mock', 'operator']);
export const FLOWS = new Set(['viewer', 'guided', 'headless']);
export const CHECKOUT_PATHS = new Set([
  'coto.mode',
  'dia.mode',
  'dia.flow',
  'dia.home_minimum_centavos',
  'coto.home_minimum_centavos',
  'coto.operator_wait_minutes',
  'mock_fail',
  'dual_demo',
  'caps.coto.per_order_centavos',
  'caps.coto.daily_centavos',
  'caps.dia.per_order_centavos',
  'caps.dia.daily_centavos',
]);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Same rule as apps/web/lib/config.ts. 0 is a real floor (no goods minimum), so a bad value is refused rather than stored as 0. */
export function isHomeFloor(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A stored wait. The reader clamps; a write outside 5..60 is refused. */
function isOperatorWait(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 5 && value <= 60;
}

export function validateCheckout(value) {
  if (!isRecord(value)) return { ok: false, error: 'checkout must be a JSON object' };
  if ('dia' in value) {
    if (!isRecord(value.dia)) return { ok: false, error: 'checkout.dia must be an object' };
    if ('mode' in value.dia && !DIA_MODES.has(value.dia.mode)) {
      return { ok: false, error: 'dia.mode must be off, mock, dry_run, self or operator' };
    }
    if ('flow' in value.dia && !FLOWS.has(value.dia.flow)) {
      return { ok: false, error: 'dia.flow must be viewer, guided or headless' };
    }
    if ('home_minimum_centavos' in value.dia && !isHomeFloor(value.dia.home_minimum_centavos)) {
      return { ok: false, error: 'dia.home_minimum_centavos must be a non-negative integer' };
    }
    if (!('mode' in value.dia)) return { ok: false, error: 'checkout.dia.mode is required' };
  }
  if ('coto' in value) {
    if (!isRecord(value.coto)) return { ok: false, error: 'checkout.coto must be an object' };
    if ('mode' in value.coto && !COTO_MODES.has(value.coto.mode)) {
      return { ok: false, error: 'coto.mode must be off, mock or operator' };
    }
    if ('home_minimum_centavos' in value.coto && !isHomeFloor(value.coto.home_minimum_centavos)) {
      return { ok: false, error: 'coto.home_minimum_centavos must be a non-negative integer' };
    }
    if ('operator_wait_minutes' in value.coto && !isOperatorWait(value.coto.operator_wait_minutes)) {
      return { ok: false, error: 'coto.operator_wait_minutes must be an integer from 5 to 60' };
    }
    if (!('mode' in value.coto)) return { ok: false, error: 'checkout.coto.mode is required' };
  }
  if ('mock_fail' in value && typeof value.mock_fail !== 'boolean') {
    return { ok: false, error: 'mock_fail must be true or false' };
  }
  if ('dual_demo' in value && typeof value.dual_demo !== 'boolean') {
    return { ok: false, error: 'dual_demo must be true or false' };
  }
  if ('caps' in value) {
    if (!isRecord(value.caps)) return { ok: false, error: 'caps must be an object' };
    for (const chain of ['dia', 'coto']) {
      if (!(chain in value.caps)) continue;
      const block = value.caps[chain];
      if (!isRecord(block)) return { ok: false, error: `caps.${chain} must be an object` };
      for (const key of ['per_order_centavos', 'daily_centavos']) {
        if (!(key in block)) continue;
        const amount = block[key];
        if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
          return { ok: false, error: `caps.${chain}.${key} must be a non-negative number` };
        }
      }
    }
  }
  return { ok: true };
}

export function derivedCheckout(values) {
  const mock = values.sandbox_mock === true || values.sandbox_mock === 'true';
  const manual = values.manual_checkout_enabled === true || values.manual_checkout_enabled === 'true';
  const flow = values.manual_checkout_flow === 'guided' || values.manual_checkout_flow === 'headless'
    ? values.manual_checkout_flow
    : 'viewer';
  const diaMode = mock ? 'mock' : manual ? 'self' : 'dry_run';
  const cotoMode = mock ? 'mock' : 'off';
  return {
    dia: { mode: diaMode, flow },
    coto: { mode: cotoMode },
    mock_fail: values.sandbox_mock_fail === true || values.sandbox_mock_fail === 'true',
    dual_demo: values.chat_dual_checkout_demo === true || values.chat_dual_checkout_demo === 'true',
    caps: {
      coto: { per_order_centavos: 0, daily_centavos: 0 },
      dia: { per_order_centavos: 0, daily_centavos: 0 },
    },
  };
}

export function applyPath(root, path, value) {
  const parts = path.split('.');
  const clone = isRecord(root) ? { ...root } : {};
  let cursor = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const child = cursor[key];
    const next = isRecord(child) ? { ...child } : {};
    cursor[key] = next;
    cursor = next;
  }
  cursor[parts[parts.length - 1]] = value;
  return clone;
}

/**
 * Next checkout row for one field set.
 *
 * A chain block that is not already on the row is created with that chain's
 * mode from `derived`, then the field is applied. Setting a minimum or a flow
 * does not change the chain's effective mode. `derived` is the whole start
 * when there is no stored object yet.
 */
export function mergeCheckoutField(existing, derived, path, value) {
  const start = isRecord(existing) ? existing : derived;
  const chain = path.startsWith('dia.') ? 'dia' : path.startsWith('coto.') ? 'coto' : null;
  let base = start;
  if (chain && !isRecord(start?.[chain])) {
    const from = isRecord(derived) && isRecord(derived[chain]) ? derived[chain].mode : undefined;
    if (typeof from === 'string') base = applyPath(start, `${chain}.mode`, from);
  }
  return applyPath(base, path, value);
}
