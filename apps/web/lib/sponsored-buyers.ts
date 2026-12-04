/**
 * Three testnet buyers with sponsored reserves, a test-USDC mint, and one
 * escrow open each. Every network call is injected, so the tests never read
 * a secret or talk to Horizon.
 *
 * The classic trustline is Circle USDC. The mint and the escrow order use
 * the SEP-41 token the escrow was deployed against. Those are different
 * assets. This file does not redeploy either contract.
 */
import { createHash } from 'node:crypto';

import type { Keypair } from '@stellar/stellar-sdk';

import type { NetworkId } from './deployments.ts';
import {
  assertSponsoredEnvelope,
  buildSponsorTransaction,
  sponsorNeed,
  type SponsorNeed,
} from './sponsor-reserves.ts';
import { CHANGITO_SPONSOR, type SponsoredPaymentRecord } from './sponsored-payments.ts';
import type { AccountBalance } from './stellar.ts';

/** 1 USDC at 7 decimals. A test mint, not a shopper basket. */
const MINT_UNITS = '10000000';
const OPEN_TIMEOUT_SECS = 3600;

export interface SponsoredOpenInput {
  orderId: string;
  amount: string;
  basketHash: string;
  timeoutSecs: number;
  contractId: string;
  method: 'open';
  network: string;
  [key: string]: unknown;
}

export interface SponsoredChannels {
  apiKey: string;
  client: {
    submitSorobanTransaction(req: { func: string; auth: string[] }): Promise<{ hash?: string }>;
  } | null;
  simulator: {
    simulate(funcXdr: string, source: string): Promise<{ auth: string[]; latestLedger: number }>;
  };
  loadRecord: null;
}

type PreparedOpen =
  | { kind: 'sign'; entries: string[]; validUntilLedger: number; func: string }
  | { kind: 'opened'; hash: string };

export interface SponsoredBuyerDeps {
  network: NetworkId;
  sponsor: Keypair;
  buyers: Keypair[];
  escrowId: string;
  usdcId: string;
  channels: SponsoredChannels;
  missing?: string[];
  loadBalances(address: string, network: NetworkId): Promise<AccountBalance[] | null>;
  loadAccount(address: string, network: NetworkId): Promise<{ sequence: string }>;
  submitSponsorship(xdr: string, network: NetworkId): Promise<{ hash: string }>;
  mint(to: string, amount: string): Promise<{ hash: string }>;
  prepareOpen(
    input: SponsoredOpenInput,
    buyer: string,
    channels: SponsoredChannels,
  ): Promise<PreparedOpen>;
  submitOpen(
    input: SponsoredOpenInput,
    buyer: string,
    signed: string[],
    channels: SponsoredChannels,
  ): Promise<{ hash: string }>;
  signAuthEntry(entryXdr: string, buyerPublicKey: string): Promise<string>;
  record(record: SponsoredPaymentRecord): void;
}

function nativeBalance(balances: AccountBalance[]): string {
  const native = balances.find((row) => row.asset_type === 'native');
  return native?.balance ?? '0';
}

function orderFields(buyer: string, escrowId: string, network: NetworkId): SponsoredOpenInput {
  const orderId = createHash('sha256').update(`order:${buyer}`).digest('hex');
  const basketHash = createHash('sha256').update(`basket:${buyer}`).digest('hex');
  return {
    orderId,
    amount: MINT_UNITS,
    basketHash,
    timeoutSecs: OPEN_TIMEOUT_SECS,
    contractId: escrowId,
    method: 'open',
    network,
  };
}

/**
 * Public addresses and 64-hex hashes only. A missing variable is its name.
 * mainnet throws before any call.
 */
export async function runSponsoredBuyers(deps: SponsoredBuyerDeps): Promise<string[]> {
  if (deps.missing && deps.missing.length > 0) return [...deps.missing];
  if (deps.network !== 'testnet') {
    throw new Error('mainnet is rejected');
  }

  const lines: string[] = [];
  for (const buyer of deps.buyers) {
    const address = buyer.publicKey();
    const balances = await deps.loadBalances(address, deps.network);
    if (balances !== null && Number(nativeBalance(balances)) > 0) {
      throw new Error('buyer already holds its own XLM');
    }

    const need: SponsorNeed = sponsorNeed(balances);
    if (need !== 'ready') {
      const account = await deps.loadAccount(deps.sponsor.publicKey(), deps.network);
      const tx = buildSponsorTransaction(
        {
          sponsorPublicKey: deps.sponsor.publicKey(),
          sponsorSequence: account.sequence,
          userPublicKey: address,
          need,
          network: deps.network,
        },
        deps.sponsor,
      );
      tx.sign(buyer);
      const xdr = tx.toXDR();
      assertSponsoredEnvelope({
        xdr,
        network: deps.network,
        sponsorPublicKey: deps.sponsor.publicKey(),
        userPublicKey: address,
        need,
      });
      await deps.submitSponsorship(xdr, deps.network);
      await deps.mint(address, MINT_UNITS);
    }

    const input = orderFields(address, deps.escrowId, deps.network);
    const prepared = await deps.prepareOpen(input, address, deps.channels);
    const hash = prepared.kind === 'opened'
      ? prepared.hash
      : await openAndSubmit(deps, input, address, prepared.entries);

    deps.record({
      address,
      sponsor: CHANGITO_SPONSOR,
      usdcTrustline: true,
      ownXlm: '0',
      escrowPayment: hash,
      sponsoredAt: Date.now(),
    });
    lines.push(address, hash);
  }
  return lines;
}

async function openAndSubmit(
  deps: SponsoredBuyerDeps,
  input: SponsoredOpenInput,
  address: string,
  entries: string[],
): Promise<string> {
  const signed: string[] = [];
  for (const entry of entries) {
    signed.push(await deps.signAuthEntry(entry, address));
  }
  const sent = await deps.submitOpen(input, address, signed, deps.channels);
  return sent.hash;
}
