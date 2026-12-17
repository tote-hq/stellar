import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { after, describe, it } from 'node:test';

import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';

import { contractIds } from '../contract-ids.ts';
import { orderEntryKey, readOrderEntry } from '../checkout/escrow-entry.ts';

const ORDER = 'd7'.repeat(32);
const realFetch = globalThis.fetch;

describe('escrow order from contract storage', () => {
  after(() => { globalThis.fetch = realFetch; });

  const answer = (body: unknown) => {
    const asked: unknown[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      asked.push(JSON.parse(String(init?.body)));
      return Response.json(body);
    }) as typeof fetch;
    return asked;
  };

  it('RU-12 reads the status an old order closed with', async () => {
    const buyer = Keypair.random().publicKey();
    const field = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
    const val = xdr.ScVal.scvMap([
      field('amount', nativeToScVal(5n, { type: 'i128' })),
      field('buyer', new Address(buyer).toScVal()),
      field('status', xdr.ScVal.scvU32(2)),
    ]);
    const entry = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contractIds('testnet').escrowId).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Order'), nativeToScVal(Buffer.from(ORDER, 'hex'), { type: 'bytes' })]),
      durability: xdr.ContractDataDurability.persistent,
      val,
    }));
    const asked = answer({ result: { entries: [{ xdr: entry.toXDR('base64') }] } });
    assert.deepEqual(await readOrderEntry(ORDER), { amount: 5n, buyer, status: 2 });
    assert.deepEqual((asked[0] as { params: unknown }).params, { keys: [orderEntryKey(ORDER)] });
  });

  it('RU-12 an order the contract does not have is null, and no answer is an error', async () => {
    answer({ result: { entries: [] } });
    assert.equal(await readOrderEntry(ORDER), null);
    answer({ error: { message: 'down' } });
    await assert.rejects(readOrderEntry(ORDER));
  });
});
