/**
 * What the shopper can already see, sent back because the next isolate
 * often cannot.
 *
 * The turn store is the Postgres `kv` table, but a deployment with no
 * database keeps it in each isolate's memory, and a row can expire or fail
 * to write, so a message can still start with an empty transcript. The browser still has
 * the lines they typed and the products on screen. Those come back on the
 * request, and when the server has no transcript yet they are written in
 * as one exchange the model reads and the shopper does not see again.
 *
 * Names and sku ids only. A price in this payload would be a number the
 * browser invented, and the grid above a pay button is filled from the
 * server's own cache.
 */

export type ShownChain = 'dia' | 'coto';

export interface ShownProduct {
  skuId: string;
  name: string;
  /** Set for a product from the Día and Coto card: the store it belongs to. */
  chain?: ShownChain;
}

const SHOWN_CAP = 8;
const SKU = /^[A-Za-z0-9_-]{1,40}$/;

/** The products a request claims are on screen. Drops prices and anything odd. */
export function shownProducts(raw: unknown): ShownProduct[] {
  if (!Array.isArray(raw)) return [];
  const out: ShownProduct[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const skuId = String((item as { skuId?: unknown }).skuId ?? '').trim();
    const name = String((item as { name?: unknown }).name ?? '')
      .replace(/[\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    if (!SKU.test(skuId) || !name) continue;
    const chain = (item as { chain?: unknown }).chain;
    out.push(chain === 'dia' || chain === 'coto' ? { skuId, name, chain } : { skuId, name });
    if (out.length >= SHOWN_CAP) break;
  }
  return out;
}

interface CompareItemLike {
  id?: string;
  name?: string;
  available?: boolean;
}

/** A block as the browser holds it, narrowed to what recall reads. */
export interface RecallBlock {
  kind: string;
  items?: { skuId?: string; name?: string }[];
  status?: string;
  chains?: ShownChain[];
  dia?: CompareItemLike[];
  coto?: CompareItemLike[];
}

/**
 * What the request should send: the available items of every finished Día
 * and Coto card, each with its store, then the last product grid. A chat
 * whose only cards are compare cards used to send nothing, and an isolate
 * with no transcript then told the shopper the comparison never happened.
 * Over the cap, the grid keeps up to half the room and the newest compare
 * items fill the rest.
 */
export function lastShown(blocks: RecallBlock[]): ShownProduct[] {
  let grid: { skuId?: string; name?: string }[] | undefined;
  const compared: { skuId?: string; name?: string; chain: ShownChain }[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    if (block.kind === 'products' && block.items?.length) grid = block.items;
    if (block.kind !== 'search_compare' || block.status === 'pending') continue;
    const chains: ShownChain[] = block.chains?.length ? block.chains : ['dia', 'coto'];
    for (const chain of chains) {
      for (const item of block[chain] ?? []) {
        if (item.available !== true || !item.id) continue;
        const key = `${chain}:${item.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        compared.push({ skuId: item.id, name: item.name, chain });
      }
    }
  }
  // The grid keeps up to half the room, so neither kind of card pushes the
  // other out. Compare items fill the rest, newest kept.
  const gridItems = shownProducts(grid);
  const compare = compared.flatMap((item) => shownProducts([item]));
  const gridRoom = compare.length ? Math.min(gridItems.length, SHOWN_CAP / 2) : SHOWN_CAP;
  const kept = compare.slice(-(SHOWN_CAP - gridRoom));
  return [...kept, ...gridItems.slice(0, SHOWN_CAP - kept.length)];
}

/** One shopper line and the reply that followed it. Context only: nothing in it is priced. */
export interface RecallExchange {
  user: string;
  assistant: string;
}

const EXCHANGE_CAP = 8;
const EXCHANGE_CHARS = 300;

function clean(text: unknown): string {
  return typeof text === 'string'
    ? text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, EXCHANGE_CHARS)
    : '';
}

/** The first exchange plus the newest ones, so a long chat keeps how it started. */
function capExchanges(list: RecallExchange[]): RecallExchange[] {
  return list.length > EXCHANGE_CAP ? [list[0], ...list.slice(-(EXCHANGE_CAP - 1))] : list;
}

/**
 * Browser side: each shopper line with the assistant text that answered it,
 * up to the next shopper line. Without the replies, an isolate with no
 * transcript read every past request as pending and redid a finished one.
 */
export function recentExchanges(blocks: { kind: string; text?: string }[]): RecallExchange[] {
  const out: RecallExchange[] = [];
  for (const block of blocks) {
    if (block.kind === 'user') {
      out.push({ user: clean(block.text), assistant: '' });
    } else if (block.kind === 'say' && out.length) {
      const last = out[out.length - 1];
      last.assistant = clean(`${last.assistant} ${block.text ?? ''}`);
    }
  }
  return capExchanges(out.filter((e) => e.user));
}

/** Server side: what a request claims was said. Drops anything that is not two strings. */
export function exchangesFrom(raw: unknown): RecallExchange[] {
  if (!Array.isArray(raw)) return [];
  const out: RecallExchange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { user, assistant } = item as { user?: unknown; assistant?: unknown };
    if (typeof user !== 'string' || typeof assistant !== 'string') continue;
    const u = clean(user);
    if (!u) continue;
    out.push({ user: u, assistant: clean(assistant) });
  }
  return capExchanges(out);
}

/**
 * One exchange to prepend when this isolate has no transcript.
 * Null when the browser sent nothing worth remembering.
 */
export function recallPair(input: {
  prior: string[];
  shown: ShownProduct[];
  exchanges?: RecallExchange[];
}): { user: string; assistant: string } | null {
  const prior = input.prior.map((line) => line.trim()).filter(Boolean).slice(-6);
  const exchanges = (input.exchanges ?? []).slice(0, EXCHANGE_CAP);
  const shown = input.shown.slice(0, SHOWN_CAP);
  if (!prior.length && !shown.length && !exchanges.length) return null;
  const user = exchanges.length
    ? ['Earlier in this chat:', ...exchanges.flatMap((e) => [`Shopper: ${e.user}`, `You: ${e.assistant || '(no reply)'}`])].join('\n')
    : prior.length
      ? prior.join('\n')
      : 'Seguimos con lo que ya vimos.';
  const lines: string[] = [];
  if (exchanges.length) {
    lines.push('Those requests were already handled. Answer only the new message. Do not redo an earlier request.');
  }
  lines.push(
    'Those lines were already said in this chat. Do not greet again. Do not ask again for a supermarket or a postal code that is already in those lines or on the session banner. If the banner has no postal code and one of the lines has one, call set_location before searching.',
  );
  if (shown.length) {
    lines.push(
      'These products are already on the shopper screen. If they ask to build the cart, search each name again and add that product with add_to_cart, then get_cart_link. Do not say the conversation was empty.',
    );
    if (shown.some((product) => product.chain)) {
      lines.push(
        'Products marked dia or coto are from the Día and Coto comparison card. When the shopper asks to build the cart for a store, add only that store\'s products with add_to_cart, one per type, then get_cart_link. Do not say the comparison did not happen.',
      );
    }
    for (const product of shown) {
      lines.push(`- ${product.name} (sku ${product.skuId}${product.chain ? `, ${product.chain}` : ''})`);
    }
  }
  return { user, assistant: lines.join('\n') };
}
