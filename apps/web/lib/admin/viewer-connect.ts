/** What the admin page posts into the Coto viewer frame. The origin is never '*'. */

export interface ViewerConnect {
  origin: string;
  message: {
    type: 'changuito-viewer-connect';
    jobId: string;
    ticket: string;
    lang: 'es';
  };
}

export function viewerConnectMessage(url: string, jobId: string, ticket: string): ViewerConnect {
  const origin = new URL(url).origin;
  return {
    origin,
    message: { type: 'changuito-viewer-connect', jobId, ticket, lang: 'es' },
  };
}

export function viewerReadyFromFrame(
  event: { source: unknown; origin: string; data?: { type?: unknown } | null },
  frameWindow: unknown,
  viewerUrl: string,
): boolean {
  if (frameWindow == null) return false;
  let origin = '';
  try {
    origin = new URL(viewerUrl).origin;
  } catch {
    return false;
  }
  return event.source === frameWindow && event.origin === origin && event.data?.type === 'changuito-viewer-ready';
}

export const VIEWER_BLANK_NOTE =
  'La pantalla no cargó. Revisá que VIEWER_PARENT_ORIGINS del sandbox incluya este sitio.';

/** A note once `src` has been set for 6s and the frame has not reported ready. */
export function viewerLoadNote(readyAt: number | null, srcSetAt: number | null, now: number): string | null {
  if (srcSetAt == null || readyAt != null) return null;
  if (now - srcSetAt < 6_000) return null;
  return VIEWER_BLANK_NOTE;
}

/**
 * A ready frame with a ticket waiting is connected.
 * A ready frame with nothing waiting asks for a fresh ticket.
 */
export function viewerFrameReady(pending: boolean): 'connect' | 'reopen' {
  return pending ? 'connect' : 'reopen';
}

export type AdminViewerReason = 'closed' | 'unreachable';

export function adminViewerBody(
  viewer: { url: string; ticket: string; jobId: string } | null,
  reason?: AdminViewerReason,
  detail?: { code?: string; message?: string },
): { url: null; reason?: AdminViewerReason; code?: string; message?: string } | { url: string; ticket: string; jobId: string } {
  if (!viewer) {
    const body: { url: null; reason?: AdminViewerReason; code?: string; message?: string } = { url: null };
    if (reason) body.reason = reason;
    if (detail?.code) body.code = detail.code;
    if (detail?.message) body.message = detail.message;
    return body;
  }
  return { url: viewer.url, ticket: viewer.ticket, jobId: viewer.jobId };
}
