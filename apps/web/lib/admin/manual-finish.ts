/**
 * Copy and rules for finishing a stopped Coto purchase by hand
 * (tote-hq/changuito-tasks#286). Pure: the order page paints it.
 */

const STEPS: Record<string, { title: string; todo: string }> = {
  login: { title: 'Entrar a la cuenta de Coto', todo: 'Iniciá sesión en Coto. Si aparece un captcha, resolvelo.' },
  delivery: { title: 'Elegir la entrega', todo: 'Elegí la sucursal o la dirección que pidió el cliente.' },
  empty_cart: { title: 'Vaciar el carrito', todo: 'Borrá los productos que quedaron de antes en el carrito.' },
  shop: { title: 'Cargar los productos', todo: 'Agregá al carrito el producto que falta, con la cantidad del pedido.' },
  checkout: {
    title: 'Pasar por la caja',
    todo: 'Avanzá con “Siguiente”: entrega, forma de pago y 1 pago. Pará cuando pida el código de la tarjeta.',
  },
  payment: { title: 'Pagar', todo: 'Escribí el código de la tarjeta y tocá “Confirmar Pago” una sola vez.' },
};

/** Where the robot stopped and what a person has to do there. */
export function stepHelp(step: string | null): { title: string; todo: string } {
  return (step ? STEPS[step] : undefined) ?? { title: 'Paso desconocido', todo: 'Abrí la pantalla para ver dónde quedó.' };
}

export function pesos(centavos: number): string {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(centavos / 100);
}

/** Digits only, 5 to 20, the same rule the sandbox applies. Spaces, dots and a leading # are typing noise. */
export function cleanOrderNumber(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.trim().replace(/^#/, '').replace(/[\s.-]/g, '');
  return /^\d{5,20}$/.test(digits) ? digits : null;
}

const FINISH: Record<string, string> = {
  checking: 'Buscando el pedido en Coto…',
  placed: 'Compra confirmada. El cliente ve la confirmación de siempre.',
  not_found: 'Ese número no aparece en Mis pedidos. Revisalo y probá de nuevo.',
  orders_unread: 'No se pudo abrir Mis pedidos. Abrilo en la pantalla y probá de nuevo.',
  cart_full: 'El carrito de Coto todavía tiene productos, así que la compra no figura hecha.',
  cart_unread: 'No se pudo leer el carrito de Coto. Fijate que la sesión siga abierta y probá de nuevo.',
  open_screen: 'Coto todavía pide la tarjeta, un código o una aprobación. Terminá eso primero.',
  used: 'Ese número ya es de otra compra de Changuito.',
  journal_off: 'Esta cuenta no puede guardar el número. Avisá al equipo técnico.',
};

/** What became of the number the operator sent. Null when they sent none. */
export function finishNote(state: string | null): string | null {
  return state ? (FINISH[state] ?? 'No se pudo confirmar la compra. Probá de nuevo.') : null;
}
