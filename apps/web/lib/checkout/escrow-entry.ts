/**
 * Read an escrow order from the contract's own storage entry.
 *
 * Simulating `find_order` needs the latest ledger header, which SDK 17.1
 * cannot decode on protocol 30. Events only reach back about three hours. The
 * entry has neither limit, so an order that closed days ago still reads closed.
 */
import { Buffer } from 'node:buffer';

import { Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';

import { contractIds } from '../contract-ids.ts';
import { fromHex } from '../order.ts';
import { rpcUrl } from '../rpc-url.ts';

/** `Key::Order(order_id)` in contracts/escrow, as a persistent ledger key. */
export function orderEntryKey(orderIdHex: string): string {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(contractIds('testnet').escrowId).toScAddress(),
    key: xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol('Order'),
      nativeToScVal(Buffer.from(fromHex(orderIdHex)), { type: 'bytes' }),
    ]),
    durability: xdr.ContractDataDurability.persistent,
  })).toXDR('base64');
}

/** The stored order in native types, or null when the contract has none. Throws when the RPC does not answer. */
export async function readOrderEntry(orderIdHex: string): Promise<unknown> {
  const res = await fetch(rpcUrl('testnet'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLedgerEntries', params: { keys: [orderEntryKey(orderIdHex)] } }),
    signal: AbortSignal.timeout(8_000),
  });
  const body = await res.json() as { result?: { entries?: { xdr?: unknown }[] | null }; error?: unknown };
  if (!res.ok || body.error || !body.result) throw new Error('rpc');
  const raw = body.result.entries?.[0]?.xdr;
  if (typeof raw !== 'string') return null;
  const data = xdr.LedgerEntryData.fromXDR(raw, 'base64');
  return data.type === 'contractData' ? scValToNative(data.value.val) : null;
}
