/**
 * What an admin panel shows before its first answer.
 * Pure, so the pages and the tests share one decision.
 */
import { viewerLoadNote } from './viewer-connect.ts';

export type ViewerPhase = 'idle' | 'opening' | 'ready' | 'failed';

/** Before the first answer the chain is loading, never off and never a mode. */
export function consoleChainState(answered: boolean, mode: string | undefined): 'loading' | string {
  if (!answered) return 'loading';
  if (!mode) return 'off';
  return mode;
}

/** A column is loading until the first answer. An answer with no rows is empty. */
export function panelState(answered: boolean, count: number): 'loading' | 'empty' | 'ready' {
  if (!answered) return 'loading';
  return count === 0 ? 'empty' : 'ready';
}

/**
 * idle → opening on Abrir, opening → ready on the frame's ready message,
 * opening → failed when {@link viewerLoadNote} has a note.
 */
export function applyViewerEvent(phase: ViewerPhase, event: 'open' | 'ready' | 'note'): ViewerPhase {
  if (event === 'ready') return 'ready';
  if (event === 'note') return phase === 'ready' ? 'ready' : 'failed';
  return 'opening';
}

export { viewerLoadNote };
