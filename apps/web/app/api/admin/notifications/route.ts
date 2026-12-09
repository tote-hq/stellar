import { PAGE_SIZE, parsePageQuery } from '../../../../lib/admin/desk.ts';
import { isAdmin, requireAdmin } from '../../../../lib/admin/guard.ts';
import { withBuyers } from '../../../../lib/admin/notes.ts';
import { adminStore } from '../../../../lib/admin/store.ts';
import { checkoutStore } from '../../../../lib/checkout/store.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = { 'cache-control': 'private, no-store' };

/**
 * One Pedidos page: PAGE_SIZE rows, newest first, after the `before` cursor.
 * Round trips are fixed (session, page, at most two buyer queries) whatever
 * the number of orders.
 */
export async function GET(req: Request): Promise<Response> {
  const admin = await requireAdmin(req);
  if (!isAdmin(admin)) return admin;
  try {
    const { filter, before } = parsePageQuery(req.url);
    const page = await adminStore().notificationPage({ filter, before, limit: PAGE_SIZE });
    const notes = await withBuyers(page.notes, (ids) => checkoutStore().buyersOf(ids));
    const next = page.more ? (page.notes.at(-1)?.id ?? null) : null;
    return Response.json({ notifications: notes, unread: page.unread, next }, { headers: HEADERS });
  } catch (err) {
    console.error('[admin/notifications]', err instanceof Error ? err.name : 'query');
    return Response.json({ notifications: [], unread: 0, next: null }, { headers: HEADERS });
  }
}
