/**
 * Home-delivery floors, goods ticket only. Pickup has no floor at either chain.
 * The numbers live here once. `checkoutConfig` is what a quote reads; a missing
 * `home_minimum_centavos` key still returns these. The shipping provision is
 * not a floor.
 */

/** Día goods ticket when the checkout row omits `dia.home_minimum_centavos`. */
export const DIA_FLOOR_WHEN_ABSENT = 1_200_000;

/** Coto goods ticket when the checkout row omits `coto.home_minimum_centavos`. */
export const COTO_FLOOR_WHEN_ABSENT = 3_000_000;

/**
 * The Spanish sentence a quote returns. Whole pesos (centavos divisible by
 * 100) have no decimals. Any other non-negative integer keeps two es-AR
 * decimals so the sentence cannot round the floor.
 */
export function homeMinimumCopy(centavos: number): string {
  return `El envío a domicilio arranca en ${formatFloorPesos(centavos)}. Podés sumar productos o retirar en una sucursal.`;
}

function formatFloorPesos(centavos: number): string {
  const whole = centavos % 100 === 0;
  const pesos = Math.trunc(centavos / 100);
  const grouped = String(pesos).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  if (whole) return `$ ${grouped}`;
  const cents = String(Math.abs(centavos % 100)).padStart(2, '0');
  return `$ ${grouped},${cents}`;
}
