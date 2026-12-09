/**
 * Buyer names for the Pedidos list. No imports: the lookup is passed in, so
 * this file stays loadable under type-stripping and does not pull the store.
 *
 * The lookup takes every order at once. One call per order was an N+1 on a
 * single connection, and it put the list at 5–9 s (tote-hq/changuito-tasks#258).
 */

export interface NoteOrder {
  orderId: string | null;
}

export type BuyersLookup = (orderIds: string[]) => Promise<Map<string, string | null>>;

export async function withBuyers<T extends NoteOrder>(
  notes: readonly T[],
  lookup: BuyersLookup,
): Promise<Array<T & { buyer: string | null }>> {
  const ids = [...new Set(notes.flatMap((note) => (note.orderId ? [note.orderId] : [])))];
  let found = new Map<string, string | null>();
  if (ids.length > 0) {
    try {
      found = await lookup(ids);
    } catch {
      found = new Map();
    }
  }
  return notes.map((note) => ({
    ...note,
    buyer: note.orderId ? (found.get(note.orderId) ?? null) : null,
  }));
}
