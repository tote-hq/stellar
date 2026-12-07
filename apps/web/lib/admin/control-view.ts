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
  if (state.control === 'human') {
    return {
      badge: 'Controla: Operador',
      tone: 'human',
      note,
      buttons: pair(false, state.phase === 'needs_human' && !pending),
    };
  }
  return { badge: 'Sin compra en curso', tone: null, note, buttons: [] };
}
