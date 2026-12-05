import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import { Keypair } from '@stellar/stellar-sdk';

import type { OrderAccount } from '../checkout/escrow-server.ts';
import { __seedOperatorAccountForTests, readAccount } from '../checkout/operator-pool.ts';
import type { SandboxJob } from '../checkout/sandbox.ts';
import type { CheckoutRecord } from '../checkout/store.ts';

/**
 * TG-12…TG-15. A press the worker can no longer classify does not settle and
 * does not refund, including after the escrow deadline.
 */

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'production';
env.TURNSTILE_SECRET_KEY = 'turnstile-test-secret';
env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = 'site-test';
env.CHG_SESSION_SECRET = 'session-test-secret';
delete env.DATABASE_URL;
delete env.SANDBOX_URL;

const ORDER = 'a1'.repeat(32);
const BASKET = 'b2'.repeat(32);
const BUYER = Keypair.random().publicKey();
const SETTLE_TX = '11'.repeat(32);
const REFUND_TX = '22'.repeat(32);

const escrow = {
  order: null as OrderAccount | null,
  settles: [] as OrderAccount[],
  refunds: [] as OrderAccount[],
};

const jobs = new Map<string, SandboxJob>();

mock.module(new URL('../checkout/escrow-server.ts', import.meta.url).href, {
  namedExports: {
    async readOrder() {
      return escrow.order;
    },
    async settleOrder(order: OrderAccount) {
      escrow.settles.push(order);
      return SETTLE_TX;
    },
    async refundOrder(order: OrderAccount) {
      escrow.refunds.push(order);
      return REFUND_TX;
    },
  },
});

mock.module(new URL('../checkout/sandbox.ts', import.meta.url).href, {
  namedExports: {
    async readJob(id: string) {
      const job = jobs.get(id);
      if (!job) throw new Error(`missing job ${id}`);
      return job;
    },
    async fetchOperatorAccountIds() {
      return ['coto-1'];
    },
    async startCotoRealJob() {
      return 'job-mock';
    },
  },
});

function openOrder(over: Partial<OrderAccount> = {}): OrderAccount {
  const now = Math.floor(Date.now() / 1000);
  return {
    orderId: ORDER,
    buyer: BUYER,
    amount: 12_500_000n,
    basketHash: BASKET,
    status: 'open',
    openedAt: now - 60,
    deadline: now + 3_000,
    receiptHash: '00'.repeat(32),
    ...over,
  };
}

function record(over: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return {
    checkoutKind: 'coto_real_v1',
    orderId: ORDER,
    buyer: BUYER,
    amount: '12500000',
    amountCents: 1250,
    basketHash: BASKET,
    arsPerUsd: 1000,
    totalDisplay: '100000',
    retailer: 'coto',
    lines: [],
    handoffUrl: null,
    createdAt: Date.now(),
    jobId: 'job-1',
    openSig: 'ab'.repeat(32),
    startedAt: Date.now(),
    mode: 'live',
    ...over,
  };
}

function cotoJob(over: Partial<SandboxJob> & { result?: SandboxJob['result'] }): SandboxJob {
  return {
    job_id: 'job-1',
    status: 'failed',
    phase: 'payment',
    result: {
      reached_payment: true,
      payment: 'unknown',
      items_added: 1,
    },
    ...over,
  };
}

describe('pay guard on the status route', () => {
  let GET: (req: Request) => Promise<Response>;
  let cookie: string;
  let store: { get: (id: string) => Promise<CheckoutRecord | undefined>; set: (rec: CheckoutRecord) => Promise<void> };

  before(async () => {
    const { mintUserToken, USER_COOKIE } = await import('../login-gate.ts');
    cookie = `${USER_COOKIE}=${encodeURIComponent(await mintUserToken(BUYER, 'session-test-secret'))}`;
    store = (await import('../checkout/store.ts')).checkoutStore();
    GET = (await import('../../app/api/checkout/status/route.ts')).GET;
  });

  beforeEach(async () => {
    escrow.order = null;
    escrow.settles = [];
    escrow.refunds = [];
    jobs.clear();
    (globalThis as { __chgCheckouts?: Map<string, CheckoutRecord> }).__chgCheckouts?.delete(ORDER);
  });

  after(() => {
    mock.reset();
  });

  const poll = () =>
    GET(new Request(`https://app.changuito.me/api/checkout/status?orderId=${ORDER}`, {
      headers: { cookie },
    }));

  it('TG-12 holds an unknown payment, alerts once, and pauses the account', async () => {
    __seedOperatorAccountForTests({
      id: 'coto-1',
      chain: 'coto',
      status: 'busy',
      currentOrder: ORDER,
      pausedReason: null,
      lockedAt: Date.now(),
      spentOn: null,
      spentCentavos: 0,
    });
    escrow.order = openOrder();
    jobs.set('job-1', cotoJob({}));
    await store.set(record({ operatorAccountId: 'coto-1' }));
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map((part) => String(part)).join(' '));
    };
    try {
      const first = await poll();
      const second = await poll();
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      const body = await first.json();
      assert.equal(body.stage, 'shopping');
      assert.equal(escrow.settles.length, 0);
      assert.equal(escrow.refunds.length, 0);
      const stored = await store.get(ORDER);
      assert.equal(stored?.outcome, undefined);
      assert.equal(stored?.payment, 'unknown');
    } finally {
      console.error = orig;
    }
    const alerts = lines.filter((line) => line.includes('unknown_outcome'));
    assert.equal(alerts.length, 1);
    const account = await readAccount('coto-1');
    assert.equal(account?.status, 'paused');
    assert.equal(account?.pausedReason, 'unknown_outcome');
  });

  it('TG-13 does not refund an unknown order past the escrow deadline', async () => {
    escrow.order = openOrder({ deadline: Math.floor(Date.now() / 1000) - 30 });
    jobs.set('job-1', cotoJob({}));
    await store.set(record());
    const res = await poll();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stage, 'shopping');
    assert.equal(escrow.settles.length, 0);
    assert.equal(escrow.refunds.length, 0);
    const stored = await store.get(ORDER);
    assert.equal(stored?.outcome, undefined);
    assert.equal(stored?.payment, 'unknown');
  });

  it('TG-14 settles a placed order and carries the charged total', async () => {
    escrow.order = openOrder();
    jobs.set('job-1', cotoJob({
      status: 'done',
      phase: 'placed',
      result: {
        reached_payment: true,
        payment: 'placed',
        store_order_id: 'C-100',
        charged_total_centavos: 100_000,
        items_added: 1,
      },
    }));
    await store.set(record());
    const res = await poll();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stage, 'done');
    assert.equal(body.chargedTotalCentavos, 100_000);
    assert.equal(escrow.settles.length, 1);
    assert.equal(escrow.refunds.length, 0);
  });

  it('TG-15 refunds a job that ended not_attempted', async () => {
    escrow.order = openOrder();
    jobs.set('job-1', cotoJob({
      result: {
        reached_payment: false,
        payment: 'not_attempted',
        code: 'pay_margin',
        items_added: 0,
      },
    }));
    await store.set(record());
    const res = await poll();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stage, 'refunded');
    assert.equal(escrow.refunds.length, 1);
    assert.equal(escrow.settles.length, 0);
  });
});
