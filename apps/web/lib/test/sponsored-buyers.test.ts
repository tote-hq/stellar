import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { Keypair, StrKey, Transaction } from '@stellar/stellar-sdk';

import { DEPLOYMENTS, type NetworkId } from '../deployments.ts';
import {
  CIRCLE_TESTNET_USDC_CODE,
  CIRCLE_TESTNET_USDC_ISSUER,
  assertSponsoredEnvelope,
  expectedSponsorOps,
  summarizeSponsorOps,
} from '../sponsor-reserves.ts';
import {
  CHANGITO_SPONSOR,
  passesSponsoredPaymentCheck,
  type SponsoredPaymentRecord,
} from '../sponsored-payments.ts';
import type { AccountBalance } from '../stellar.ts';
// This module does not exist yet. The tests fail at load until it does.
import { runSponsoredBuyers } from '../sponsored-buyers.ts';

/**
 * Contract for runSponsoredBuyers: sponsor three new buyers with 0 XLM of
 * their own, mint them USDC, and open one escrow order each through
 * Channels. Every dependency is a fake. No Horizon, no friendbot, no faucet,
 * no network, and no secret beyond Keypair.random().
 *
 * deps, as this file passes them:
 * - network, sponsor, buyers, escrowId, usdcId, missing?
 * - loadBalances(address, network): null means the account is not on the ledger
 * - loadAccount(address, network): the sponsor's sequence
 * - submitSponsorship(xdr, network): the sponsor-and-buyer signed envelope
 * - mint(to, amount): USDC on usdcId
 * - prepareOpen(input, buyer, channels) / submitOpen(input, buyer, signed, channels)
 * - channels: { apiKey, client, simulator, loadRecord: null }
 * - signAuthEntry(entryXdr, buyerPublicKey)
 * - record(record): receives the SponsoredPaymentRecord built for each
 *   successful buyer, so the final check can be observed.
 *
 * faucet, friendbot, usdcAsAdmin, liveSponsorDeps and submitBuyerFee are also
 * on deps as traps. Calling any of them fails the test.
 */

const ESCROW_ID = 'CA4BDF4U65OHCO6AB4KRJWBRZ4BJBZURDFNFKJDEZAKQRCUNJZFLN72S';
const USDC_ID = 'CAOPLEE4NVOVEBYRO7NHG5K4FEML5O5C5AATYBK4FCDLYRAJFZWBNN3E';

const HEX64 = /^[0-9a-f]{64}$/;
const SECRET_KEY = /S[A-Z2-7]{55}/;

/** The four calls each buyer must go through, in this order. */
const FLOW = ['submitSponsorship', 'mint', 'prepareOpen', 'submitOpen'];
const TRAPS = ['faucet', 'friendbot', 'usdcAsAdmin', 'liveSponsorDeps', 'submitBuyerFee'];

const CIRCLE_LINE: AccountBalance = {
  asset_type: 'credit_alphanum4',
  asset_code: CIRCLE_TESTNET_USDC_CODE,
  asset_issuer: CIRCLE_TESTNET_USDC_ISSUER,
  balance: '0.0000000',
};

function nativeLine(balance: string): AccountBalance {
  return { asset_type: 'native', balance };
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface Call {
  name: string;
  buyer?: string;
  args: unknown[];
}

interface OpenInput {
  contractId: string;
  network: string;
  [key: string]: unknown;
}

interface ChannelsArg {
  apiKey: string;
  client: { submitSorobanTransaction(req: { func: string; auth: string[] }): Promise<{ hash?: string }> } | null;
  simulator: { simulate(funcXdr: string, source: string): Promise<{ auth: string[]; latestLedger: number }> };
  loadRecord: null;
}

/** Ledger state the fakes read and write. Shared across runs for idempotence. */
interface World {
  balances: Map<string, AccountBalance[] | null>;
  opened: Map<string, string>;
  sequence: bigint;
}

function newWorld(): World {
  return { balances: new Map(), opened: new Map(), sequence: 100n };
}

function harness(opts: {
  sponsor: Keypair;
  buyers: Keypair[];
  world?: World;
  network?: NetworkId;
  missing?: string[];
}) {
  const world = opts.world ?? newWorld();
  const network = opts.network ?? 'testnet';
  const calls: Call[] = [];
  const traps: string[] = [];
  const records: SponsoredPaymentRecord[] = [];
  const sponsorships: { xdr: string; buyer: string }[] = [];

  const channels: ChannelsArg = {
    apiKey: 'test-channels-key',
    client: {
      async submitSorobanTransaction(req) {
        calls.push({ name: 'channelsSubmit', args: [req] });
        return { hash: sha(`open:${req.func}:${req.auth.join(',')}`) };
      },
    },
    simulator: {
      async simulate() {
        throw new Error('simulator must not run: prepareOpen is a fake here');
      },
    },
    loadRecord: null,
  };

  function trap(name: string) {
    return async () => {
      traps.push(name);
      throw new Error(`${name} must not be called`);
    };
  }

  const deps = {
    network,
    sponsor: opts.sponsor,
    buyers: opts.buyers,
    escrowId: ESCROW_ID,
    usdcId: USDC_ID,
    channels,
    ...(opts.missing ? { missing: opts.missing } : {}),

    async loadBalances(address: string, net: NetworkId): Promise<AccountBalance[] | null> {
      calls.push({ name: 'loadBalances', buyer: address, args: [address, net] });
      if (address === opts.sponsor.publicKey()) return [nativeLine('1000.0000000')];
      return world.balances.has(address) ? (world.balances.get(address) ?? null) : null;
    },

    async loadAccount(address: string, net: NetworkId): Promise<{ sequence: string }> {
      calls.push({ name: 'loadAccount', args: [address, net] });
      return { sequence: world.sequence.toString() };
    },

    async submitSponsorship(xdr: string, net: NetworkId): Promise<{ hash: string }> {
      const tx = new Transaction(xdr, DEPLOYMENTS[net].networkPassphrase);
      const first = tx.operations[0] as { sponsoredId?: string };
      const buyer = String(first.sponsoredId ?? '');
      calls.push({ name: 'submitSponsorship', buyer, args: [xdr, net] });
      sponsorships.push({ xdr, buyer });
      world.sequence += 1n;
      world.balances.set(buyer, [nativeLine('0.0000000'), CIRCLE_LINE]);
      return { hash: Buffer.from(tx.hash()).toString('hex') };
    },

    async mint(to: string, amount: unknown): Promise<{ hash: string }> {
      calls.push({ name: 'mint', buyer: to, args: [to, amount] });
      return { hash: sha(`mint:${to}:${String(amount)}`) };
    },

    async prepareOpen(
      input: OpenInput,
      buyer: string,
      ch: ChannelsArg,
    ): Promise<
      | { kind: 'sign'; entries: string[]; validUntilLedger: number; func: string }
      | { kind: 'opened'; hash: string }
    > {
      calls.push({ name: 'prepareOpen', buyer, args: [input, buyer, ch] });
      const hash = world.opened.get(buyer);
      if (hash) return { kind: 'opened', hash };
      return { kind: 'sign', entries: [`entry:${buyer}`], validUntilLedger: 5000, func: `func:${buyer}` };
    },

    async signAuthEntry(entryXdr: string, buyerPublicKey: string): Promise<string> {
      calls.push({ name: 'signAuthEntry', buyer: buyerPublicKey, args: [entryXdr, buyerPublicKey] });
      return `signed:${entryXdr}`;
    },

    async submitOpen(input: OpenInput, buyer: string, signed: string[], ch: ChannelsArg): Promise<{ hash: string }> {
      calls.push({ name: 'submitOpen', buyer, args: [input, buyer, signed, ch] });
      // Channels is the source and pays the fee, as server/channels.ts does.
      if (!ch.client) throw new Error('channels client missing');
      const sent = await ch.client.submitSorobanTransaction({ func: `func:${buyer}`, auth: signed });
      const hash = String(sent.hash);
      world.opened.set(buyer, hash);
      return { hash };
    },

    record(record: SponsoredPaymentRecord): void {
      records.push(record);
    },

    faucet: trap('faucet'),
    friendbot: trap('friendbot'),
    usdcAsAdmin: trap('usdcAsAdmin'),
    liveSponsorDeps: trap('liveSponsorDeps'),
    submitBuyerFee: trap('submitBuyerFee'),
  };

  return { deps, calls, traps, records, sponsorships, world, channels };
}

function named(calls: Call[], name: string, buyer?: string): Call[] {
  return calls.filter((c) => c.name === name && (buyer === undefined || c.buyer === buyer));
}

function isPublicLine(line: string): boolean {
  return StrKey.isValidEd25519PublicKey(line) || StrKey.isValidContract(line) || HEX64.test(line);
}

function threeBuyers(): { sponsor: Keypair; buyers: Keypair[] } {
  return { sponsor: Keypair.random(), buyers: [Keypair.random(), Keypair.random(), Keypair.random()] };
}

async function happyRun() {
  const { sponsor, buyers } = threeBuyers();
  const h = harness({ sponsor, buyers });
  const lines = await runSponsoredBuyers(h.deps);
  return { ...h, sponsor, buyers, lines };
}

describe('runSponsoredBuyers: order of calls', () => {
  it('sponsors, mints, then opens the escrow order for each new buyer', async () => {
    const { calls, buyers, traps } = await happyRun();
    for (const buyer of buyers) {
      const flow = calls.filter((c) => c.buyer === buyer.publicKey() && FLOW.includes(c.name)).map((c) => c.name);
      assert.deepEqual(flow, FLOW, `call order for ${buyer.publicKey()}`);
    }
    assert.deepEqual(traps, []);
  });

  it('submits a create-and-trust sponsorship that both the sponsor and the buyer signed', async () => {
    const { sponsorships, sponsor, buyers } = await happyRun();
    assert.equal(sponsorships.length, buyers.length);
    for (const buyer of buyers) {
      const sent = sponsorships.filter((s) => s.buyer === buyer.publicKey());
      assert.equal(sent.length, 1, `one sponsorship for ${buyer.publicKey()}`);
      const tx = assertSponsoredEnvelope({
        xdr: sent[0]!.xdr,
        network: 'testnet',
        sponsorPublicKey: sponsor.publicKey(),
        userPublicKey: buyer.publicKey(),
        need: 'create-and-trust',
      });
      assert.deepEqual(
        summarizeSponsorOps(tx.operations),
        expectedSponsorOps({ userPublicKey: buyer.publicKey(), need: 'create-and-trust' }),
      );
      assert.equal(tx.source, sponsor.publicKey());
    }
  });

  it('signs the auth entries with the buyer between prepare and submit', async () => {
    const { calls, buyers } = await happyRun();
    for (const buyer of buyers) {
      const mine = calls.filter((c) => c.buyer === buyer.publicKey());
      const names = mine.map((c) => c.name);
      const sign = names.indexOf('signAuthEntry');
      assert.ok(sign > names.indexOf('prepareOpen'), 'signAuthEntry after prepareOpen');
      assert.ok(sign < names.indexOf('submitOpen'), 'signAuthEntry before submitOpen');
      const submit = named(calls, 'submitOpen', buyer.publicKey())[0]!;
      assert.deepEqual(submit.args[2], [`signed:entry:${buyer.publicKey()}`]);
    }
  });
});

describe('runSponsoredBuyers: zero XLM and mint', () => {
  it('mints USDC to each buyer public key and never asks a faucet or friendbot', async () => {
    const { calls, buyers, traps, deps } = await happyRun();
    assert.equal(deps.usdcId, USDC_ID);
    assert.notEqual(deps.usdcId, deps.escrowId);
    for (const buyer of buyers) {
      const mints = named(calls, 'mint', buyer.publicKey());
      assert.equal(mints.length, 1, `one mint for ${buyer.publicKey()}`);
      assert.equal(mints[0]!.args[0], buyer.publicKey());
      assert.ok(Number(mints[0]!.args[1]) > 0, 'mint amount is positive');
    }
    assert.equal(named(calls, 'mint').length, buyers.length);
    assert.ok(!traps.includes('faucet'), 'faucet was called');
    assert.ok(!traps.includes('friendbot'), 'friendbot was called');
    assert.ok(!traps.includes('usdcAsAdmin'), 'usdcAsAdmin was called');
    assert.ok(!traps.includes('liveSponsorDeps'), 'liveSponsorDeps was called');
  });

  it('rejects an existing account that holds XLM of its own and does not sponsor it', async () => {
    const sponsor = Keypair.random();
    const funded = Keypair.random();
    const world = newWorld();
    world.balances.set(funded.publicKey(), [nativeLine('5.0000000')]);
    const h = harness({ sponsor, buyers: [funded], world });

    try {
      await runSponsoredBuyers(h.deps);
    } catch {
      // Throwing is an acceptable way to reject. What matters is below.
    }

    assert.equal(named(h.calls, 'submitSponsorship').length, 0);
    assert.equal(named(h.calls, 'mint', funded.publicKey()).length, 0);
    assert.equal(named(h.calls, 'prepareOpen', funded.publicKey()).length, 0);
    assert.equal(named(h.calls, 'submitOpen', funded.publicKey()).length, 0);
    assert.equal(h.records.filter((r) => r.address === funded.publicKey()).length, 0);
    assert.deepEqual(h.traps, []);
  });
});

describe('runSponsoredBuyers: Channels pays the fee', () => {
  it('opens on the escrow id with a channels object whose loadRecord is null', async () => {
    const { calls, buyers, channels } = await happyRun();
    for (const buyer of buyers) {
      for (const name of ['prepareOpen', 'submitOpen']) {
        const [call] = named(calls, name, buyer.publicKey());
        assert.ok(call, `${name} for ${buyer.publicKey()}`);
        const input = call.args[0] as OpenInput;
        const ch = call.args[name === 'prepareOpen' ? 2 : 3] as ChannelsArg;
        assert.equal(input.contractId, ESCROW_ID);
        assert.notEqual(input.contractId, USDC_ID);
        assert.equal(call.args[1], buyer.publicKey());
        assert.equal(ch.loadRecord, null);
        assert.equal(ch, channels);
      }
    }
  });

  it('submits through the Channels client once per buyer and returns a 64 hex order hash', async () => {
    const { calls, buyers, world, lines } = await happyRun();
    assert.equal(named(calls, 'channelsSubmit').length, buyers.length);
    for (const buyer of buyers) {
      const hash = world.opened.get(buyer.publicKey());
      assert.ok(hash, `order opened for ${buyer.publicKey()}`);
      assert.match(hash, HEX64);
      assert.ok(lines.includes(hash), `order hash ${hash} is printed`);
    }
  });

  it('never calls a buyer-paid fee path', async () => {
    const { traps } = await happyRun();
    assert.ok(!traps.includes('submitBuyerFee'), 'submitBuyerFee was called');
  });
});

describe('runSponsoredBuyers: output', () => {
  it('prints only public addresses and 64 hex hashes, never a secret', async () => {
    const { lines, sponsor, buyers } = await happyRun();
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.ok(isPublicLine(line), `line is not an address or a hash: ${line.slice(0, 8)}…`);
      assert.doesNotMatch(line, SECRET_KEY);
      for (const kp of [sponsor, ...buyers]) {
        assert.ok(!line.includes(kp.secret()), 'a secret key was printed');
      }
    }
    for (const buyer of buyers) {
      assert.ok(lines.includes(buyer.publicKey()), `buyer ${buyer.publicKey()} is printed`);
    }
  });

  it('prints only the missing variable name and calls nothing', async () => {
    const { sponsor, buyers } = threeBuyers();
    const h = harness({ sponsor, buyers, missing: ['STELLAR_RESOLVER_SECRET'] });
    const lines = await runSponsoredBuyers(h.deps);
    assert.deepEqual(lines, ['STELLAR_RESOLVER_SECRET']);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.traps, []);
    assert.deepEqual(h.records, []);
  });

  it('prints one line per missing variable, in order', async () => {
    const { sponsor, buyers } = threeBuyers();
    const h = harness({ sponsor, buyers, missing: ['STELLAR_RESOLVER_SECRET', 'CHANNELS_API_KEY'] });
    const lines = await runSponsoredBuyers(h.deps);
    assert.deepEqual(lines, ['STELLAR_RESOLVER_SECRET', 'CHANNELS_API_KEY']);
    assert.deepEqual(h.calls, []);
  });

  it('rejects mainnet and submits nothing', async () => {
    const { sponsor, buyers } = threeBuyers();
    const h = harness({ sponsor, buyers, network: 'mainnet' });
    let lines: string[] | null = null;
    let error: unknown = null;
    try {
      lines = await runSponsoredBuyers(h.deps);
    } catch (err) {
      error = err;
    }
    if (lines) {
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /mainnet/i);
      assert.match(lines[0]!, /reject/i);
    } else {
      assert.ok(error instanceof Error, 'mainnet must throw or return one line');
      assert.match(error.message, /mainnet/i);
    }
    for (const name of ['submitSponsorship', 'mint', 'prepareOpen', 'signAuthEntry', 'submitOpen', 'channelsSubmit']) {
      assert.equal(named(h.calls, name).length, 0, `${name} ran on mainnet`);
    }
    assert.deepEqual(h.traps, []);
    assert.deepEqual(h.records, []);
  });
});

describe('runSponsoredBuyers: final check and idempotence', () => {
  it('records a sponsored payment that passes the check for every buyer', async () => {
    const { records, buyers, world, sponsor } = await happyRun();
    assert.equal(records.length, buyers.length);
    for (const buyer of buyers) {
      const rec = records.find((r) => r.address === buyer.publicKey());
      assert.ok(rec, `record for ${buyer.publicKey()}`);
      assert.equal(rec.sponsor, CHANGITO_SPONSOR);
      assert.notEqual(rec.sponsor, sponsor.publicKey());
      assert.equal(rec.usdcTrustline, true);
      assert.equal(rec.ownXlm, '0');
      assert.equal(rec.escrowPayment, world.opened.get(buyer.publicKey()));
      assert.equal(passesSponsoredPaymentCheck(rec), true);
    }
  });

  it('a second run does not sponsor again and returns the same order hashes', async () => {
    const first = await happyRun();
    const hashes = first.buyers.map((b) => first.world.opened.get(b.publicKey()));
    for (const buyer of first.buyers) {
      assert.deepEqual(first.world.balances.get(buyer.publicKey()), [nativeLine('0.0000000'), CIRCLE_LINE]);
    }

    const second = harness({ sponsor: first.sponsor, buyers: first.buyers, world: first.world });
    const lines = await runSponsoredBuyers(second.deps);

    assert.equal(named(second.calls, 'submitSponsorship').length, 0);
    assert.equal(named(second.calls, 'submitOpen').length, 0);
    assert.equal(named(second.calls, 'signAuthEntry').length, 0);
    assert.equal(named(second.calls, 'channelsSubmit').length, 0);
    assert.deepEqual(second.traps, []);

    first.buyers.forEach((buyer, i) => {
      const hash = hashes[i]!;
      assert.match(hash, HEX64);
      assert.equal(second.world.opened.get(buyer.publicKey()), hash);
      assert.ok(lines.includes(hash), `same order hash ${hash} is printed again`);
      const rec = second.records.find((r) => r.address === buyer.publicKey());
      assert.ok(rec, `record for ${buyer.publicKey()} on the second run`);
      assert.equal(rec.escrowPayment, hash);
      assert.equal(passesSponsoredPaymentCheck(rec), true);
    });
    for (const line of lines) {
      assert.ok(isPublicLine(line), `line is not an address or a hash: ${line.slice(0, 8)}…`);
    }
  });
});
