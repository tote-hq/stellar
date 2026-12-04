/**
 * Three new testnet buyers: sponsored reserves, a test-USDC mint, one escrow
 * open each. Channels pays the open fee.
 *
 *   node --experimental-strip-types scripts/sponsored-buyers.mjs
 *
 * Identities comprador1, comprador2 and comprador3 come from the stellar CLI.
 * The sponsor is STELLAR_SPONSOR_SECRET, or the changuito-sponsor identity.
 * STELLAR_RESOLVER_SECRET mints. OZ_CHANNELS_API_KEY pays the fee.
 * This process prints public addresses and hashes only. It never prints a
 * secret, and it does not call friendbot or the faucet.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Keypair, Transaction, hash, xdr } from '@stellar/stellar-sdk';
import nextEnv from '@next/env';

import { preimageForWallet, walletAuthEntry } from '../apps/web/lib/auth-entry.ts';
import { DEPLOYMENTS } from '../apps/web/lib/deployments.ts';
import {
  channelsClient,
  channelsKey,
  prepareOpen,
  stellarSimulator,
  submitOpen,
} from '../apps/web/lib/server/channels.ts';
import { usdcAsAdmin } from '../apps/web/lib/server/resolver.ts';
import { runSponsoredBuyers } from '../apps/web/lib/sponsored-buyers.ts';
import { liveSponsorDeps } from '../apps/web/lib/sponsor-flow.ts';
import { accountBalances } from '../apps/web/lib/stellar.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
nextEnv.loadEnvConfig(join(ROOT, 'apps', 'web'), true, { info: () => {}, error: () => {} });

const BUYERS = ['comprador1', 'comprador2', 'comprador3'];
const ESCROW_ID = 'CA4BDF4U65OHCO6AB4KRJWBRZ4BJBZURDFNFKJDEZAKQRCUNJZFLN72S';
const USDC_ID = 'CAOPLEE4NVOVEBYRO7NHG5K4FEML5O5C5AATYBK4FCDLYRAJFZWBNN3E';
const PASS = DEPLOYMENTS.testnet.networkPassphrase;

function identitySecret(name) {
  const result = spawnSync('stellar', ['keys', 'secret', name], { encoding: 'utf8' });
  if (result.status !== 0) return '';
  return String(result.stdout ?? '').trim();
}

function sponsorSecret() {
  const fromEnv = process.env.STELLAR_SPONSOR_SECRET?.trim();
  if (fromEnv) return fromEnv;
  return identitySecret('changuito-sponsor');
}

function keyOrNull(secret) {
  try {
    return Keypair.fromSecret(secret);
  } catch {
    return null;
  }
}

function buyerKey(name) {
  const secret = identitySecret(name);
  if (!secret) return null;
  return keyOrNull(secret);
}

function signAuthEntry(entryXdr, buyerPublicKey, buyers) {
  const buyer = buyers.find((kp) => kp.publicKey() === buyerPublicKey);
  if (!buyer) throw new Error('buyer key is not loaded');
  const preimage = xdr.HashIdPreimage.fromXDR(preimageForWallet(entryXdr, PASS), 'base64');
  const raw = Buffer.from(buyer.sign(hash(preimage.toXDR()))).toString('base64');
  return walletAuthEntry(entryXdr, raw, PASS);
}

const missing = [];
const sponsorRaw = sponsorSecret();
if (!sponsorRaw) missing.push('STELLAR_SPONSOR_SECRET');
if (!process.env.STELLAR_RESOLVER_SECRET?.trim()) missing.push('STELLAR_RESOLVER_SECRET');
if (!process.env.OZ_CHANNELS_API_KEY?.trim()) missing.push('OZ_CHANNELS_API_KEY');

const buyers = [];
for (const name of BUYERS) {
  const kp = buyerKey(name);
  if (!kp) missing.push(name);
  else buyers.push(kp);
}

if (missing.length > 0) {
  for (const name of missing) console.log(name);
  process.exit(0);
}

const sponsor = keyOrNull(sponsorRaw);
if (!sponsor) {
  console.log('STELLAR_SPONSOR_SECRET');
  process.exit(0);
}
const flow = liveSponsorDeps(sponsor);

const lines = await runSponsoredBuyers({
  network: 'testnet',
  sponsor,
  buyers,
  escrowId: ESCROW_ID,
  usdcId: USDC_ID,
  missing: [],
  channels: {
    apiKey: channelsKey(),
    client: await channelsClient(),
    simulator: stellarSimulator('testnet'),
    loadRecord: async () => null,
  },
  loadBalances: (address, network) => accountBalances(address, network),
  loadAccount: (address, network) => flow.loadAccount(address, network),
  submitSponsorship: (signedXdr, network) => flow.submitTransaction(
    new Transaction(signedXdr, DEPLOYMENTS[network].networkPassphrase),
    network,
  ),
  async mint(to, amount) {
    const tx = await usdcAsAdmin('testnet').mint({ to, amount: BigInt(amount) });
    const sent = await tx.signAndSend();
    const hash = sent.sendTransactionResponse?.hash;
    if (!hash) throw new Error('mint submitted without a hash');
    return { hash };
  },
  prepareOpen,
  submitOpen,
  signAuthEntry: (entry, buyerPublicKey) => signAuthEntry(entry, buyerPublicKey, buyers),
  record() {},
});

for (const line of lines) console.log(line);
