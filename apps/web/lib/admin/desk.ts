/**
 * Pedidos desk copy. No imports: the strip-types test runner and the
 * client page can both load this file.
 */

export type NoteTone = 'warn' | 'neutral' | 'ok';

export interface NoteChip {
  word: string;
  tone: NoteTone;
}

/** First six characters, with a hash. The full id stays in the title. */
export function shortOrderId(orderId: string): string {
  return `#${orderId.slice(0, 6)}`;
}

/** First four and last four. A missing wallet is an em dash, never a blank. */
export function shortWallet(address: string | null | undefined): string {
  if (!address) return '—';
  if (address.length <= 8) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/** Age of a note. Under a minute stays "hace un momento". */
export function relativeAge(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return 'hace un momento';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `hace ${hours} h`;
}

/** Kind chip beside the state sentence. An unknown kind is a neutral Aviso. */
export function noteKindChip(kind: string): NoteChip {
  if (kind === 'needs_human') return { word: 'Necesita una persona', tone: 'warn' };
  if (kind === 'needs_shopper') return { word: 'Espera al cliente', tone: 'neutral' };
  if (kind === 'missing_card') return { word: 'Falta tarjeta', tone: 'warn' };
  if (kind === 'placed') return { word: 'Hecho', tone: 'ok' };
  if (kind === 'failed') return { word: 'No se completó', tone: 'warn' };
  return { word: 'Aviso', tone: 'neutral' };
}

/**
 * Sin atender hides a read note. Todos keeps every note. Two notes for
 * one order stay two rows: the desk never merges them.
 */
export function visibleNotes<T extends { readAt: string | null }>(
  notes: readonly T[],
  filter: 'open' | 'all',
): T[] {
  if (filter === 'all') return [...notes];
  return notes.filter((note) => note.readAt === null);
}

/** Rows per Pedidos page, newest first. */
export const PAGE_SIZE = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Pedidos page a request asks for. Filter defaults to Sin atender. A
 * cursor that is not a notification id is dropped, so it never reaches SQL.
 */
export function parsePageQuery(url: string): { filter: 'open' | 'all'; before: string | null } {
  const params = new URL(url, 'http://local').searchParams;
  const filter = params.get('filter') === 'all' ? 'all' : 'open';
  const raw = params.get('before');
  const before = raw && UUID.test(raw) ? raw : null;
  return { filter, before };
}
