/**
 * Home-delivery minimums, goods ticket only. Pickup has no minimum at either chain.
 * The copy lives here so a quote can refuse before the lock without a UI import.
 */

/** Coto goods ticket, in centavos. Home delivery is refused below this. */
export const HOME_MINIMUM_CENTAVOS = 3_000_000;

export const HOME_MINIMUM_COPY =
  'El envío a domicilio arranca en $ 30.000. Podés sumar productos o retirar en una sucursal.';

/** Día operator goods ticket, in centavos. Home delivery is refused below this. */
export const DIA_HOME_MINIMUM_CENTAVOS = 1_200_000;

export const DIA_HOME_MINIMUM_COPY =
  'El envío a domicilio arranca en $ 12.000. Podés sumar productos o retirar en una sucursal.';
