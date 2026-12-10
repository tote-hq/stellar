/**
 * Who drives the Coto operator browser, as the admin page should paint it.
 * Text names the state. Tone is extra and never the only signal.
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
  buttons: ControlButton[];
  note: string | null;
};

const CHANGING = 'Cambiando el control…';
const WATCHERS = 'Pueden mirar varias personas. Solo quien tomó el control usa la pantalla.';
const SHOPPER = 'El cliente tiene que responder en la app. No hace falta hacer nada acá.';

function pair(take: boolean, handBack: boolean): ControlButton[] {
  return [
    { label: 'Tomar control', testId: 'admin-take-control', enabled: take },
    { label: 'Devolver al agente', testId: 'admin-hand-back', enabled: handBack },
  ];
}

/** `pending` disables both actions and asks the page to show the changing note. */
export function controlView(
  state: { control: OperatorControl; phase?: string | null },
  pending: boolean,
): ControlView {
  const note = pending ? CHANGING : null;
  if (state.control === 'agent') {
    return {
      badge: 'Controla: Agente',
      tone: 'agent',
      note,
      buttons: pair(!pending, false),
    };
  }
  // The sandbox reports `human` while the shopper answers too (the agent must
  // not drive), but the operator has nothing to do then (changuito-tasks#259).
  if (state.control === 'human' && state.phase === 'needs_shopper') {
    return {
      badge: 'Espera al cliente',
      tone: null,
      note: note ?? SHOPPER,
      buttons: pair(false, false),
    };
  }
  if (state.control === 'human') {
    // Several admins can watch one screen. Tomar control stays on in
    // needs_human so another admin can take it from the one who has it;
    // only the one who took it last can use the screen (changuito-tasks#268).
    const open = state.phase === 'needs_human' && !pending;
    return {
      badge: 'Controla: Operador',
      tone: 'human',
      note: note ?? (state.phase === 'needs_human' ? WATCHERS : null),
      buttons: pair(open, open),
    };
  }
  return { badge: 'Sin compra en curso', tone: null, note, buttons: [] };
}
