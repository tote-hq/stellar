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
 * The operator-wait field shows the server value while it still matches the
 * last value the poll wrote. A draft the admin typed is left alone.
 * `seen` is the ref captured before the updater runs.
 */
export function nextWaitDraft(current: string, seen: string, server: string): string {
  return current === seen ? server : current;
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
