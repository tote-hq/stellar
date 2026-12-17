import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RESOLVE_CONFIRM, resolveNote } from '../admin/resolve-copy.ts';
import { timelineRows } from '../admin/order-timeline.ts';

describe('resolve copy', () => {
  it('every result has its own sentence, and only a close is done', () => {
    const results = ['settled', 'refunded', 'busy', 'used', 'failed', 'rejected', undefined];
    assert.equal(new Set(results.map((row) => resolveNote(row).text)).size, results.length);
    assert.deepEqual(results.filter((row) => resolveNote(row).done), ['settled', 'refunded']);
    assert.equal(new Set(Object.values(RESOLVE_CONFIRM).map((row) => row.button)).size, 3);
  });

  it('the timeline names the operator who decided', () => {
    const [row] = timelineRows([{ source: 'web', seq: null, kind: 'operator_resolve', at: 0, detail: { admin: '0123456789ab', outcome: 'placed' } }]);
    assert.deepEqual([row?.label, row?.actor, row?.facts], ['Resuelto a mano', 'operador 0123456789ab', 'outcome=placed']);
  });
});
