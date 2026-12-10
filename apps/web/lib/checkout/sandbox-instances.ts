/**
 * Which sandbox instance holds which operator account.
 *
 * `SANDBOX_URLS` is a comma-separated list of instance bases. When it is
 * unset or blank, `SANDBOX_URL` is that one instance. The account map is
 * whatever each instance reports on GET /accounts. An id two instances
 * both report is dropped, so one account is never served by two of them.
 */

const ACCOUNT_FETCH_MS = 3000;

/** HTTPS bases, de-duplicated. HTTP is kept only when `NODE_ENV` is `development`. */
export function instanceUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = urlList(env.SANDBOX_URLS);
  const raw = listed ?? urlList(env.SANDBOX_URL) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const base = normalizeBase(item, env);
    if (!base || seen.has(base)) continue;
    seen.add(base);
    out.push(base);
  }
  return out;
}

/**
 * Account id to the instance base that reported it. An id reported by two
 * instances is logged and left out. A timeout, a non-OK response, or a
 * body without `ids` contributes nothing from that instance.
 */
export async function accountMap(env: NodeJS.ProcessEnv = process.env): Promise<Map<string, string>> {
  const bases = instanceUrls(env);
  const headers = { authorization: `Bearer ${env.SANDBOX_TOKEN ?? ''}` };
  const reports = await Promise.all(bases.map(async (base) => ({ base, ids: await accountIds(base, headers) })));
  const map = new Map<string, string>();
  const dropped = new Set<string>();
  for (const report of reports) {
    for (const id of report.ids) {
      if (dropped.has(id)) continue;
      const previous = map.get(id);
      if (previous === undefined) {
        map.set(id, report.base);
        continue;
      }
      if (previous === report.base) continue;
      map.delete(id);
      dropped.add(id);
      console.error(`[sandbox-instances] dropped id reported by two instances id=${id}`);
    }
  }
  return map;
}

/** Base URL for `accountId`, or null when no single instance reports it. */
export async function baseFor(accountId: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const map = await accountMap(env);
  return map.get(accountId) ?? null;
}

/** A non-empty comma list. Blank or unset is null so the caller can fall back. */
function urlList(raw: string | undefined): string[] | null {
  if (raw == null) return null;
  const parts = raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  return parts.length > 0 ? parts : null;
}

function normalizeBase(raw: string, env: NodeJS.ProcessEnv): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const https = url.protocol === 'https:';
  const httpInDev = url.protocol === 'http:' && env.NODE_ENV === 'development';
  if (!https && !httpInDev) return null;
  const path = url.pathname.replace(/\/$/, '');
  return `${url.origin}${path}`;
}

async function accountIds(base: string, headers: { authorization: string }): Promise<string[]> {
  try {
    const res = await fetch(`${base}/accounts`, {
      headers,
      signal: AbortSignal.timeout(ACCOUNT_FETCH_MS),
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { ids?: unknown };
    if (!Array.isArray(body.ids)) return [];
    const ids: string[] = [];
    for (const id of body.ids) {
      if (typeof id !== 'string') continue;
      const trimmed = id.trim();
      if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) continue;
      ids.push(trimmed);
    }
    return ids;
  } catch {
    return [];
  }
}
