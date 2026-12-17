/**
 * Copy for closing a Coto order held as unknown (tote-hq/changuito-tasks#287).
 * Pure: the order page paints it.
 */
export type ResolveChoice = 'placed' | 'not_placed' | 'closed';

/** What the second press does, in full, before it does it. */
export const RESOLVE_CONFIRM: Record<ResolveChoice, { text: string; button: string }> = {
  placed: {
    text: 'Vas a cobrar el depósito del cliente con este número de pedido. No se puede deshacer.',
    button: 'Sí, cobrar el depósito',
  },
  not_placed: {
    text: 'Vas a devolverle el depósito al cliente. Si Coto cobró, esa plata no vuelve. No se puede deshacer.',
    button: 'Sí, devolver el depósito',
  },
  closed: {
    text: 'No se mueve plata: solo se cierra el pedido y se libera la cuenta.',
    button: 'Sí, cerrar el pedido',
  },
};

const RESULT: Record<string, string> = {
  settled: 'Listo: el depósito quedó cobrado y la cuenta, libre. El cliente ve la confirmación de siempre.',
  refunded: 'Listo: el depósito volvió al cliente y la cuenta quedó libre.',
  busy: 'Otra persona lo está resolviendo ahora. Esperá un momento y fijate cómo quedó.',
  used: 'Ese número ya es de otra compra de Changuito. Revisalo.',
  failed: 'No se pudo cerrar el depósito. El pedido sigue igual; probá de nuevo.',
  rejected: 'Este pedido ya no está para resolver. Recargá la página.',
};

/** What a press did. A result this page does not know, or none, never reads as success. */
export function resolveNote(result: unknown): { text: string; done: boolean } {
  const text = typeof result === 'string' ? RESULT[result] : undefined;
  return {
    text: text ?? 'No hubo respuesta. Puede haberse hecho igual: recargá la página antes de probar de nuevo.',
    done: result === 'settled' || result === 'refunded',
  };
}
