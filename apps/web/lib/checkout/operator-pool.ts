/**
 * One purchase at a time per operator account.
 *
 * The account row is the lock. Credentials never land here (R10): the worker
 * reports ids, and a row it does not report is left unused. The queue is the
 * orders waiting for a free reported account. A claim is one UPDATE … RETURNING
 * so two checkouts cannot take the same row.
 */
import { db, hasDatabase, type Sql } from '../db.ts';
import { kvGet, kvSet } from '../kv.ts';

export type OperatorChain = 'dia' | 'coto';
export type AccountStatus = 'free' | 'busy' | 'paused' | 'off';

/** 30 minutes before the escrow deadline, plus 10 minutes to run the job. */
export const HEAD_MARGIN_MS = 40 * 60 * 1000;
/**
 * Longest operator escrow lock tote-hq/changuito-tasks#226 allows
 * (max(2h, 60 min wait + 90 min) = 150 minutes), plus five minutes.
 */
export const STALE_AFTER_MS = (150 + 5) * 60 * 1000;

const QUEUE_KEY = 'operator-queue';
const QUEUE_TTL_SECONDS = 60 * 60 * 24;
const ACCOUNT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface PoolAccount {
  id: string;
  chain: OperatorChain;
  status: AccountStatus;
  currentOrder: string | null;
  pausedReason: string | null;
  lockedAt: number | null;
  /** Calendar day in America/Argentina/Buenos_Aires, or null when nothing was spent. */
  spentOn: string | null;
  spentCentavos: number;
}

interface QueuedOrder {
  chain: OperatorChain;
  orderId: string;
  enqueuedAt: number;
  seq: number;
  deadlineMs: number;
  totalCentavos: number;
}

interface PoolState {
  accounts: Map<string, PoolAccount>;
  queue: QueuedOrder[];
  reported: Set<string>;
  engaged: boolean;
  seq: number;
}

export interface AcquireArgs {
  reportedIds: readonly string[];
  now?: number;
  deadlineMs?: number;
  totalCentavos?: number;
  dailyCentavos?: number;
  /** Queued orders for this chain are returned for the existing refund path. */
  chainOff?: boolean;
}

export type AcquireResult =
  | { kind: 'acquired'; accountId: string; capRemainingCentavos: number; expiredOrderIds?: string[] }
  | { kind: 'queued'; position: number; expiredOrderIds?: string[] }
  | { kind: 'refund'; reason: 'margin' | 'off'; orderIds: string[]; expiredOrderIds?: string[] };

export interface ReleaseResult {
  refundOrderIds: string[];
  promoted: { orderId: string; accountId: string; capRemainingCentavos: number } | null;
}

/** A checkout row, only the fields a release can be decided from. */
export interface OperatorFinishRecord {
  operatorAccountId?: string;
  payment?: string;
  outcome?: 'settled' | 'refunded';
  chargedTotalCentavos?: number;
  operatorResolved?: boolean;
  lockCentavos?: number;
}

/**
 * The release a closed checkout record already implies.
 * `null` leaves the account locked: no account, no outcome, or an unknown payment.
 * An order an operator resolved counts the approved lock when nobody read the
 * total, so a purchase never counts as free against the daily cap.
 */
export function finishFromRecord(rec: OperatorFinishRecord): { outcome: string; charged: number } | null {
  if (!rec.operatorAccountId || rec.payment === 'unknown' || !rec.outcome) return null;
  if (rec.outcome === 'settled') {
    return { outcome: 'placed', charged: rec.chargedTotalCentavos ?? (rec.operatorResolved ? rec.lockCentavos : undefined) ?? 0 };
  }
  return { outcome: rec.payment ?? 'not_attempted', charged: 0 };
}

/** One line for a release that did not come from a job that just finished. No wallet, no amounts. */
export function logOperatorRelease(kind: 'from_record' | 'order_closed' | 'stale', accountId: string, orderId: string): void {
  console.error(`[operator-pool] release=${kind} account=${accountId} order=${orderId.slice(0, 8)}`);
}

const UNKNOWN_OUTCOME = 'unknown_outcome';

/**
 * Opening the account screen pauses the account. The status and reason it had
 * before ride in `pausedReason`, so closing the screen can put them back.
 */
export const ACCOUNT_SCREEN = 'account_screen:';

export function screenReason(status: AccountStatus, pausedReason: string | null): string {
  return ACCOUNT_SCREEN + JSON.stringify({ s: status, r: pausedReason });
}

export function previousScreen(reason: string | null): { status: AccountStatus; pausedReason: string | null } | null {
  if (!reason?.startsWith(ACCOUNT_SCREEN)) return null;
  try {
    const parsed = JSON.parse(reason.slice(ACCOUNT_SCREEN.length)) as { s?: unknown; r?: unknown };
    if (typeof parsed.s !== 'string' || !['free', 'busy', 'paused', 'off'].includes(parsed.s)) return null;
    if (parsed.r != null && typeof parsed.r !== 'string') return null;
    return { status: parsed.s as AccountStatus, pausedReason: parsed.r ?? null };
  } catch {
    return null;
  }
}

/**
 * How this order still holds the account: buying, paused because its outcome
 * was unknown, or either of those under an open account screen. Null when it
 * does not, or when the account was paused for another reason.
 */
export function accountHold(
  row: Pick<PoolAccount, 'status' | 'currentOrder' | 'pausedReason'>,
  orderId: string,
): 'busy' | 'paused' | 'screen' | null {
  if (row.currentOrder !== orderId) return null;
  if (row.status === 'busy') return 'busy';
  if (row.status !== 'paused') return null;
  if (row.pausedReason === UNKNOWN_OUTCOME) return 'paused';
  const before = previousScreen(row.pausedReason);
  const held = before?.status === 'busy' || (before?.status === 'paused' && before.pausedReason === UNKNOWN_OUTCOME);
  return held ? 'screen' : null;
}

const g = globalThis as { __chgOperatorPool?: PoolState };
let testSql: Sql | null = null;
let reportedHook: (() => Promise<readonly string[]>) | null = null;
let queueTail: Promise<void> = Promise.resolve();

function state(): PoolState {
  return (g.__chgOperatorPool ??= {
    accounts: new Map(),
    queue: [],
    reported: new Set(),
    engaged: false,
    seq: 0,
  });
}

function accountSql(): Sql | null {
  if (testSql) return testSql;
  if (hasDatabase()) return db();
  return null;
}

/** Tests only. `null` drops the injected client and the in-memory rows. */
export function __resetOperatorPoolForTests(): void {
  const pool = state();
  pool.accounts.clear();
  pool.queue.length = 0;
  pool.reported.clear();
  pool.engaged = false;
  pool.seq = 0;
  testSql = null;
  reportedHook = null;
}

/** Tests only. A direct Postgres client, so two claims can run at once. */
export function __useSqlPoolForTests(sql: Sql | null): void {
  testSql = sql;
  if (sql) state().engaged = true;
}

/** Tests only. When set, account discovery does not call the worker. */
export function __setReportedAccountsForTests(next: (() => Promise<readonly string[]>) | null): void {
  reportedHook = next;
}

/** Tests only. `reported: false` is a row the worker did not name. */
export function __seedOperatorAccountForTests(row: PoolAccount, opts?: { reported?: boolean }): void {
  const pool = state();
  pool.engaged = true;
  pool.accounts.set(row.id, { ...row });
  if (opts?.reported === false) pool.reported.delete(row.id);
  else pool.reported.add(row.id);
}

export function poolEngaged(): boolean {
  return state().engaged;
}

/** A reported account that is free or busy. Paused, off, and unreported do not count. */
export function chainHasRunnableAccount(chain: OperatorChain): boolean {
  const pool = state();
  for (const row of pool.accounts.values()) {
    if (row.chain !== chain) continue;
    if (!pool.reported.has(row.id)) continue;
    if (row.status === 'paused' || row.status === 'off') continue;
    return true;
  }
  return false;
}

export function spendDay(now: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now));
}

function spentOnDay(row: PoolAccount, day: string): number {
  if (row.spentOn !== day) return 0;
  return row.spentCentavos;
}

function remaining(row: PoolAccount, dailyCentavos: number, now: number): number {
  const left = dailyCentavos - spentOnDay(row, spendDay(now));
  return left > 0 ? left : 0;
}

/** A cap that is missing, NaN or negative is 0, so it refuses every order (#212). */
export function capCentavos(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

export function orderFitsCaps(
  chain: OperatorChain,
  orderCentavos: number,
  rawCaps: { perOrder: number; daily: number },
  now = Date.now(),
): boolean {
  if (!Number.isSafeInteger(orderCentavos) || orderCentavos < 0) return false;
  const caps = { perOrder: capCentavos(rawCaps?.perOrder), daily: capCentavos(rawCaps?.daily) };
  if (orderCentavos > caps.perOrder) return false;
  if (!poolEngaged()) return orderCentavos <= caps.daily;
  const day = spendDay(now);
  const pool = state();
  const eligible = [...pool.accounts.values()].filter(
    (row) => row.chain === chain && pool.reported.has(row.id) && row.status !== 'paused' && row.status !== 'off',
  );
  if (eligible.length === 0) return orderCentavos <= caps.daily;
  return eligible.some((row) => orderCentavos + spentOnDay(row, day) <= caps.daily);
}

function isAccountId(id: string): boolean {
  return ACCOUNT_ID.test(id);
}

function chainOf(id: string): OperatorChain | null {
  if (id.startsWith('dia-')) return 'dia';
  if (id.startsWith('coto-')) return 'coto';
  return null;
}

function mapRow(raw: Record<string, unknown>): PoolAccount {
  const locked = raw.locked_at;
  let lockedAt: number | null = null;
  if (locked instanceof Date) lockedAt = locked.getTime();
  else if (typeof locked === 'string') {
    const parsed = Date.parse(locked);
    lockedAt = Number.isNaN(parsed) ? null : parsed;
  }
  const spent = raw.spent_on;
  let spentOn: string | null = null;
  if (spent instanceof Date) spentOn = spent.toISOString().slice(0, 10);
  else if (typeof spent === 'string' && spent.length >= 10) spentOn = spent.slice(0, 10);
  const amount = raw.spent_centavos;
  const spentCentavos = typeof amount === 'number' ? amount : Number(amount ?? 0);
  return {
    id: String(raw.id),
    chain: raw.chain === 'dia' ? 'dia' : 'coto',
    status: (raw.status as AccountStatus) ?? 'free',
    currentOrder: raw.current_order == null ? null : String(raw.current_order),
    pausedReason: raw.paused_reason == null ? null : String(raw.paused_reason),
    lockedAt,
    spentOn,
    spentCentavos: Number.isFinite(spentCentavos) ? spentCentavos : 0,
  };
}

async function findHeld(orderId: string): Promise<PoolAccount | null> {
  const sql = accountSql();
  if (sql) {
    const rows = await sql`
      select id, chain, status, current_order, paused_reason, locked_at, spent_on, spent_centavos
        from operator_account
       where current_order = ${orderId} and status = 'busy'
       limit 1`;
    return rows[0] ? mapRow(rows[0] as Record<string, unknown>) : null;
  }
  for (const row of state().accounts.values()) {
    if (row.status === 'busy' && row.currentOrder === orderId) return { ...row };
  }
  return null;
}

async function readRow(id: string): Promise<PoolAccount | null> {
  const sql = accountSql();
  if (sql) {
    const rows = await sql`
      select id, chain, status, current_order, paused_reason, locked_at, spent_on, spent_centavos
        from operator_account
       where id = ${id}`;
    return rows[0] ? mapRow(rows[0] as Record<string, unknown>) : null;
  }
  const row = state().accounts.get(id);
  return row ? { ...row } : null;
}

export async function readAccount(id: string): Promise<PoolAccount | null> {
  return readRow(id);
}

/**
 * Write `next` only while the row is still as `before` says. False when
 * another release or claim got there first: that row is not ours to write.
 */
export async function saveHeld(before: PoolAccount, next: PoolAccount): Promise<boolean> {
  const sql = accountSql();
  const pool = state();
  if (sql) {
    const lockedAt = next.lockedAt == null ? null : new Date(next.lockedAt);
    const rows = await sql`
      update operator_account
         set status = ${next.status},
             current_order = ${next.currentOrder},
             paused_reason = ${next.pausedReason},
             locked_at = ${lockedAt},
             spent_on = ${next.spentOn},
             spent_centavos = ${next.spentCentavos},
             updated_at = now()
       where id = ${before.id}
         and current_order is not distinct from ${before.currentOrder}
         and status = ${before.status}
         and paused_reason is not distinct from ${before.pausedReason}
      returning id`;
    if (!rows[0]) return false;
  } else {
    const now = pool.accounts.get(before.id);
    if (
      !now || now.currentOrder !== before.currentOrder
      || now.status !== before.status || now.pausedReason !== before.pausedReason
    ) return false;
  }
  pool.accounts.set(next.id, { ...next });
  return true;
}

async function hasFree(chain: OperatorChain, reportedIds: readonly string[]): Promise<boolean> {
  const ids = reportedIds.filter(isAccountId);
  if (ids.length === 0) return false;
  const sql = accountSql();
  if (sql) {
    const rows = await sql`
      select id from operator_account
       where chain = ${chain}
         and status = 'free'
         and id in ${sql(ids)}
       limit 1`;
    return Boolean(rows[0]);
  }
  for (const row of state().accounts.values()) {
    if (row.chain === chain && row.status === 'free' && ids.includes(row.id)) return true;
  }
  return false;
}

async function claim(chain: OperatorChain, orderId: string, reportedIds: readonly string[], now: number): Promise<PoolAccount | null> {
  const ids = reportedIds.filter(isAccountId);
  if (ids.length === 0) return null;
  const sql = accountSql();
  if (sql) {
    const rows = await sql`
      update operator_account
         set status = 'busy',
             current_order = ${orderId},
             locked_at = now(),
             updated_at = now()
       where id = (
         select id from operator_account
          where chain = ${chain}
            and status = 'free'
            and id in ${sql(ids)}
          order by id
          for update skip locked
          limit 1
       )
      returning id, chain, status, current_order, paused_reason, locked_at, spent_on, spent_centavos`;
    if (!rows[0]) return null;
    const row = mapRow(rows[0] as Record<string, unknown>);
    state().accounts.set(row.id, { ...row });
    return row;
  }
  const pool = state();
  let picked: PoolAccount | null = null;
  for (const row of pool.accounts.values()) {
    if (row.chain !== chain || row.status !== 'free' || !ids.includes(row.id)) continue;
    if (!picked || row.id < picked.id) picked = row;
  }
  if (!picked) return null;
  picked.status = 'busy';
  picked.currentOrder = orderId;
  picked.lockedAt = now;
  return { ...picked };
}

function queueLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function isQueued(value: unknown): value is QueuedOrder {
  if (!value || typeof value !== 'object') return false;
  const row = value as QueuedOrder;
  return (row.chain === 'dia' || row.chain === 'coto') && typeof row.orderId === 'string' && typeof row.seq === 'number';
}

async function loadQueue(): Promise<void> {
  if (!hasDatabase() || testSql) return;
  try {
    const value = await kvGet(QUEUE_KEY);
    if (!Array.isArray(value)) return;
    state().queue = value.filter(isQueued);
  } catch (err) {
    console.error('[operator-pool] queue', err instanceof Error ? err.name : 'read');
  }
}

async function saveQueue(): Promise<void> {
  if (!hasDatabase() || testSql) return;
  try {
    await kvSet(QUEUE_KEY, state().queue, QUEUE_TTL_SECONDS);
  } catch (err) {
    console.error('[operator-pool] queue', err instanceof Error ? err.name : 'write');
  }
}

function sorted(chain: OperatorChain): QueuedOrder[] {
  return state().queue
    .filter((row) => row.chain === chain)
    .sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.seq - b.seq);
}

function someoneAhead(chain: OperatorChain, orderId: string): boolean {
  const mine = state().queue.find((row) => row.chain === chain && row.orderId === orderId);
  return sorted(chain).some((row) => {
    if (row.orderId === orderId) return false;
    if (!mine) return true;
    return row.enqueuedAt < mine.enqueuedAt || (row.enqueuedAt === mine.enqueuedAt && row.seq < mine.seq);
  });
}

function dropQueued(chain: OperatorChain, orderId: string): void {
  const pool = state();
  pool.queue = pool.queue.filter((row) => !(row.chain === chain && row.orderId === orderId));
}

function enqueue(chain: OperatorChain, orderId: string, args: AcquireArgs, now: number): number {
  const pool = state();
  const existing = pool.queue.find((row) => row.chain === chain && row.orderId === orderId);
  if (!existing) {
    pool.queue.push({
      chain,
      orderId,
      enqueuedAt: now,
      seq: ++pool.seq,
      deadlineMs: args.deadlineMs ?? now + 3600 * 1000,
      totalCentavos: args.totalCentavos ?? 0,
    });
  }
  const index = sorted(chain).findIndex((row) => row.orderId === orderId);
  return index + 1;
}

function outOfMargin(deadlineMs: number | undefined, now: number): boolean {
  if (deadlineMs == null) return false;
  return deadlineMs - now < HEAD_MARGIN_MS;
}

/**
 * Drops every queued order promote() would drop: less than {@link HEAD_MARGIN_MS}
 * left before the escrow deadline. Returns those order ids.
 */
function pruneExpired(chain: OperatorChain, now: number): string[] {
  const dropped: string[] = [];
  for (const row of sorted(chain)) {
    if (!outOfMargin(row.deadlineMs, now)) continue;
    dropQueued(chain, row.orderId);
    dropped.push(row.orderId);
    console.error(`[operator-pool] queue=expired chain=${chain} order=${row.orderId.slice(0, 8)}`);
  }
  return dropped;
}

function acquired(row: PoolAccount, dailyCentavos: number, now: number): AcquireResult {
  return { kind: 'acquired', accountId: row.id, capRemainingCentavos: remaining(row, dailyCentavos, now) };
}

function withExpired(result: AcquireResult, expiredOrderIds: string[]): AcquireResult {
  return { ...result, expiredOrderIds };
}

async function acquireLocked(chain: OperatorChain, orderId: string, args: AcquireArgs, now: number): Promise<AcquireResult> {
  // This order is judged below. pruneExpired drops every other row that is
  // already out of margin, so a dead head cannot keep a free account idle.
  const pool = state();
  const mine = pool.queue.find((row) => row.chain === chain && row.orderId === orderId);
  if (mine) dropQueued(chain, orderId);
  const expiredOrderIds = pruneExpired(chain, now);
  if (mine) pool.queue.push(mine);
  if (expiredOrderIds.length > 0) await saveQueue();
  const daily = args.dailyCentavos ?? 0;
  const held = await findHeld(orderId);
  if (held) return withExpired(acquired(held, daily, now), expiredOrderIds);
  if (someoneAhead(chain, orderId)) {
    const position = enqueue(chain, orderId, args, now);
    await saveQueue();
    return withExpired({ kind: 'queued', position }, expiredOrderIds);
  }
  const queued = state().queue.find((row) => row.chain === chain && row.orderId === orderId);
  const deadline = queued?.deadlineMs ?? args.deadlineMs;
  // Short margin refunds only an order that would start now. One still waiting
  // for a busy account stays queued; the release that frees the account refunds it.
  if (outOfMargin(deadline, now)) {
    if (await hasFree(chain, args.reportedIds)) {
      dropQueued(chain, orderId);
      await saveQueue();
      return withExpired({ kind: 'refund', reason: 'margin', orderIds: [orderId] }, expiredOrderIds);
    }
    const position = enqueue(chain, orderId, args, now);
    await saveQueue();
    return withExpired({ kind: 'queued', position }, expiredOrderIds);
  }
  const row = await claim(chain, orderId, args.reportedIds, now);
  if (row) {
    dropQueued(chain, orderId);
    await saveQueue();
    return withExpired(acquired(row, daily, now), expiredOrderIds);
  }
  const position = enqueue(chain, orderId, args, now);
  await saveQueue();
  return withExpired({ kind: 'queued', position }, expiredOrderIds);
}

export async function acquire(chain: OperatorChain, orderId: string, args: AcquireArgs): Promise<AcquireResult> {
  const now = args.now ?? Date.now();
  if (args.chainOff) {
    return queueLock(async () => {
      await loadQueue();
      const ids = sorted(chain).map((row) => row.orderId);
      state().queue = state().queue.filter((row) => row.chain !== chain);
      if (!ids.includes(orderId)) ids.push(orderId);
      await saveQueue();
      return { kind: 'refund', reason: 'off', orderIds: ids };
    });
  }
  const held = await findHeld(orderId);
  if (held) return acquired(held, args.dailyCentavos ?? 0, now);
  if (sorted(chain).length === 0 && !outOfMargin(args.deadlineMs, now)) {
    const row = await claim(chain, orderId, args.reportedIds, now);
    if (row) return acquired(row, args.dailyCentavos ?? 0, now);
  }
  return queueLock(async () => {
    await loadQueue();
    return acquireLocked(chain, orderId, args, now);
  });
}

async function promote(chain: OperatorChain, reportedIds: readonly string[], now: number, dailyCentavos: number): Promise<ReleaseResult> {
  const refundOrderIds = pruneExpired(chain, now);
  if (refundOrderIds.length > 0) await saveQueue();
  while (true) {
    const head = sorted(chain)[0];
    if (!head) {
      await saveQueue();
      return { refundOrderIds, promoted: null };
    }
    if (outOfMargin(head.deadlineMs, now)) {
      dropQueued(chain, head.orderId);
      refundOrderIds.push(head.orderId);
      continue;
    }
    const row = await claim(chain, head.orderId, reportedIds, now);
    if (!row) {
      await saveQueue();
      return { refundOrderIds, promoted: null };
    }
    dropQueued(chain, head.orderId);
    await saveQueue();
    return {
      refundOrderIds,
      promoted: { orderId: head.orderId, accountId: row.id, capRemainingCentavos: remaining(row, dailyCentavos, now) },
    };
  }
}

/** Null when the order no longer holds the account. Reads again when another write lands first. */
async function letGo(id: string, orderId: string, charged: number | null, now: number): Promise<PoolAccount | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await readRow(id);
    const hold = row ? accountHold(row, orderId) : null;
    if (!row || !hold) return null;
    const day = spendDay(now);
    const next: PoolAccount = {
      ...row,
      // An open account screen still holds the profile: the account is free once it closes.
      status: hold === 'screen' ? 'paused' : 'free',
      pausedReason: hold === 'screen' ? screenReason('free', null) : null,
      currentOrder: null,
      lockedAt: null,
      ...(charged === null ? {} : { spentOn: day, spentCentavos: spentOnDay(row, day) + charged }),
    };
    if (await saveHeld(row, next)) return next;
  }
  throw new Error('account row kept changing');
}

export async function release(
  id: string,
  orderId: string,
  outcome: string,
  chargedCentavos = 0,
  opts?: { now?: number; reportedIds?: readonly string[]; dailyCentavos?: number },
): Promise<ReleaseResult> {
  if (outcome === 'unknown') return { refundOrderIds: [], promoted: null };
  const now = opts?.now ?? Date.now();
  const row = await letGo(id, orderId, outcome === 'placed' ? chargedCentavos : null, now);
  if (!row) return { refundOrderIds: [], promoted: null };
  const reported = opts?.reportedIds ?? [...state().reported];
  return queueLock(async () => {
    await loadQueue();
    return promote(row.chain, reported, now, opts?.dailyCentavos ?? 0);
  });
}

/**
 * Pause the account this order is using because nobody can tell whether it
 * paid. Only while the order still has it: a late status poll must not pause
 * an account that was already resolved and may be buying something else.
 */
export async function pauseUnknown(id: string, orderId: string): Promise<void> {
  const row = await readRow(id);
  const hold = row ? accountHold(row, orderId) : null;
  if (!row || !hold || hold === 'paused') return;
  // Under an open account screen the pause is what the account goes back to when it closes.
  const pausedReason = hold === 'screen' ? screenReason('paused', UNKNOWN_OUTCOME) : UNKNOWN_OUTCOME;
  if (row.pausedReason === pausedReason) return;
  await saveHeld(row, { ...row, status: 'paused', pausedReason });
}

export async function queuePosition(chain: OperatorChain, orderId: string): Promise<number | null> {
  const index = sorted(chain).findIndex((row) => row.orderId === orderId);
  return index === -1 ? null : index + 1;
}

/**
 * A long lock is released only when the worker still knows the job and has
 * reported it terminal. A job the worker no longer has stays locked for issue 6.
 */
export function releaseAllowed(input: { jobTerminal: boolean; jobKnown: boolean }): boolean {
  return input.jobKnown && input.jobTerminal;
}

export async function releaseIfStale(id: string, now = Date.now()): Promise<boolean> {
  const row = await readRow(id);
  if (!row || row.status !== 'busy' || row.lockedAt == null || !row.currentOrder) return false;
  if (now - row.lockedAt < STALE_AFTER_MS) return false;
  const orderId = row.currentOrder;
  await release(id, orderId, 'stale', 0, { now });
  logOperatorRelease('stale', id, orderId);
  return true;
}

async function busyIds(): Promise<string[]> {
  const sql = accountSql();
  if (sql) {
    const rows = await sql`select id from operator_account where status = 'busy' order by id`;
    return rows.map((raw) => String((raw as { id: unknown }).id));
  }
  return [...state().accounts.values()]
    .filter((row) => row.status === 'busy')
    .map((row) => row.id)
    .sort();
}

/** Frees every busy row past {@link STALE_AFTER_MS}. The ids are the ones `releaseIfStale` freed. */
export async function sweepStale(now = Date.now()): Promise<string[]> {
  const freed: string[] = [];
  for (const id of await busyIds()) {
    if (await releaseIfStale(id, now)) freed.push(id);
  }
  return freed;
}

/**
 * Insert reported ids the table does not have yet, and nothing else. A row
 * that exists keeps its status. The reported set in memory stays as it is: an
 * instance that timed out names no ids, and a release promotes from that set.
 */
export async function registerReported(ids: readonly string[]): Promise<void> {
  const sql = accountSql();
  if (!sql) return;
  for (const id of ids.filter(isAccountId)) {
    const chain = chainOf(id);
    if (!chain) continue;
    await sql`
      insert into operator_account (id, chain, status)
      values (${id}, ${chain}, 'free')
      on conflict (id) do nothing`;
  }
}

/** Insert reported ids the table does not have yet, then mirror the rows. */
export async function hydrateReported(ids: readonly string[]): Promise<void> {
  const clean = ids.filter(isAccountId);
  const sql = accountSql();
  if (!sql) {
    if (!state().engaged) return;
    for (const id of clean) state().reported.add(id);
    return;
  }
  const pool = state();
  pool.engaged = true;
  pool.reported = new Set(clean);
  await registerReported(clean);
  const rows = await sql`
    select id, chain, status, current_order, paused_reason, locked_at, spent_on, spent_centavos
      from operator_account`;
  pool.accounts.clear();
  for (const raw of rows) {
    const row = mapRow(raw as Record<string, unknown>);
    pool.accounts.set(row.id, row);
  }
}

export function reportedSnapshot(): string[] {
  return [...state().reported];
}

/** Every account row. Credentials are not on the row (R10). */
export async function listOperatorAccounts(): Promise<PoolAccount[]> {
  const sql = accountSql();
  if (sql) {
    const rows = await sql`
      select id, chain, status, current_order, paused_reason, locked_at, spent_on, spent_centavos
        from operator_account
       order by id`;
    return rows.map((raw) => mapRow(raw as Record<string, unknown>));
  }
  return [...state().accounts.values()]
    .map((row) => ({ ...row }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Orders waiting for an account, oldest first within each chain. */
export async function listOperatorQueue(): Promise<{ chain: OperatorChain; orderId: string; position: number }[]> {
  await loadQueue();
  const out: { chain: OperatorChain; orderId: string; position: number }[] = [];
  for (const chain of ['coto', 'dia'] as const) {
    const rows = sorted(chain);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      out.push({ chain, orderId: row.orderId, position: i + 1 });
    }
  }
  return out;
}
