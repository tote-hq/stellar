/** Types for the plain checkout-row module. The implementation has no imports. */

export const DIA_MODES: ReadonlySet<string>;
export const COTO_MODES: ReadonlySet<string>;
export const FLOWS: ReadonlySet<string>;
export const CHECKOUT_PATHS: ReadonlySet<string>;

export function isHomeFloor(value: unknown): boolean;

export function validateCheckout(
  value: unknown,
): { ok: true } | { ok: false; error: string };

export function derivedCheckout(values: Record<string, unknown>): CheckoutRow;

export function applyPath(root: unknown, path: string, value: unknown): CheckoutRow;

export function mergeCheckoutField(
  existing: unknown,
  derived: unknown,
  path: string,
  value: unknown,
): CheckoutRow;

export interface CheckoutBlock {
  mode: string;
  flow?: string;
  home_minimum_centavos?: number;
}

export interface CheckoutRow {
  dia: CheckoutBlock;
  coto: CheckoutBlock;
}
