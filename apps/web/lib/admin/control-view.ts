/**
 * Who drives the Coto operator browser, as the admin page should paint it.
 * Text names the state. Tone is extra and never the only signal.
 *
 * One button at a time, for the person reading it (tote-hq/changuito-tasks#285):
 * two buttons, one of which changed nothing, left an operator guessing.
 */

export type OperatorControl = 'agent' | 'human' | null;

export type ControlButton = {
  label: string;
  testId: 'admin-take-control' | 'admin-hand-back';
  enabled: boolean;
};

export type ControlView = {
  badge: string;
  /** `null` is the idle tone. The badge text still names that state. */
  tone: 'agent' | 'human' | null;
  button: ControlButton | null;
  note: string | null;
};

const CHANGING = 'Cambiando el control…';

function take(enabled: boolean): ControlButton {
  return { label: 'Tomar control', testId: 'admin-take-control', enabled };
}

function handBack(enabled: boolean): ControlButton {
  return { label: 'Devolver al agente', testId: 'admin-hand-back', enabled };
}

/**
 * `mine` is true when this admin took control, false when another one did, and
 * null when nobody did: the robot stopped by itself. `pending` disables the
 * button while a change is on its way.
 */
export function controlView(
  state: { control: OperatorControl; phase?: string | null; mine?: boolean | null },
  pending: boolean,
): ControlView {
  const changing = pending ? CHANGING : null;
  if (state.control === 'agent') {
    return { badge: 'Controla: Agente', tone: 'agent', note: changing, button: take(!pending) };
  }
  if (state.control !== 'human') {
    return { badge: 'Sin compra en curso', tone: null, note: changing, button: null };
  }
  // The sandbox reports `human` while the shopper answers too (the agent must
  // not drive), but the operator has nothing to do then (changuito-tasks#259).
  if (state.phase === 'needs_shopper') {
    return {
      badge: 'Espera al cliente',
      tone: null,
      note: changing ?? 'El cliente tiene que responder en la app. No hace falta hacer nada acá.',
      button: null,
    };
  }
  if (state.phase !== 'needs_human') {
    return { badge: 'Controla: Operador', tone: 'human', note: changing ?? 'El agente está frenando…', button: handBack(false) };
  }
  // Several admins can watch. Only the one who took control last uses the
  // screen, and any other one can take it (changuito-tasks#268).
  if (state.mine === false) {
    return {
      badge: 'Controla: Otro operador',
      tone: 'human',
      note: changing ?? 'Podés mirar. Para usar la pantalla, tomá el control.',
      button: take(!pending),
    };
  }
  if (state.mine === true) {
    return {
      badge: 'Tenés el control',
      tone: 'human',
      note: changing ?? 'El agente no hace nada hasta que se lo devuelvas.',
      button: handBack(!pending),
    };
  }
  return {
    badge: 'El agente pidió ayuda',
    tone: 'human',
    note: changing ?? 'Resolvelo en la pantalla de Coto. Después devolvele el control.',
    button: handBack(!pending),
  };
}

/** What a press did. A rejected press has to say so: before, nothing showed. */
export function controlResultNote(to: 'human' | 'agent', result: 'accepted' | 'rejected' | 'failed'): string {
  if (result === 'failed') return 'No hubo respuesta. Probá de nuevo.';
  if (to === 'human') {
    return result === 'accepted'
      ? 'Listo, tenés el control.'
      : 'No se pudo tomar el control: el agente está pagando o la compra ya terminó.';
  }
  return result === 'accepted'
    ? 'Listo, el agente sigue desde donde quedó la página. En el pago solo revisa si ya se hizo: no paga.'
    : 'El agente todavía no puede seguir: falta un código o una aprobación, o la compra ya terminó.';
}
