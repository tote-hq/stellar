import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { applyViewerEvent, consoleChainState, nextWaitDraft, panelState, viewerLoadNote } from '../admin/loading.ts';

describe('admin loading states', () => {
  it('before the first answer the console is loading, not off or empty', () => {
    assert.equal(consoleChainState(false, undefined), 'loading');
    assert.notEqual(consoleChainState(false, 'off'), 'off');
    assert.notEqual(consoleChainState(false, undefined), '');
    assert.equal(panelState(false, 0), 'loading');
    assert.notEqual(panelState(false, 0), 'empty');
  });

  it('an answer with modes.coto.mode operator gives operator', () => {
    assert.equal(consoleChainState(true, 'operator'), 'operator');
    assert.equal(panelState(true, 0), 'empty');
    assert.equal(panelState(true, 2), 'ready');
  });

  it('nextWaitDraft shows the server wait until the admin types', () => {
    assert.equal(nextWaitDraft('', '', '30'), '30');
    assert.equal(nextWaitDraft('30', '30', '45'), '45');
    assert.equal(nextWaitDraft('50', '30', '30'), '50');
  });

  it('nextWaitDraft still fills the first answer when seen is written before the updater runs', () => {
    let seen = '';
    const server = '30';
    const captured = seen;
    seen = server;
    assert.equal(nextWaitDraft('', captured, server), '30');
  });

  it('the viewer goes idle to opening to ready, and opening to failed at 6s', () => {
    assert.equal(applyViewerEvent('idle', 'open'), 'opening');
    assert.equal(applyViewerEvent('opening', 'ready'), 'ready');
    assert.equal(viewerLoadNote(null, 1_000, 6_999), null);
    const note = viewerLoadNote(null, 1_000, 7_000);
    assert.equal(note, 'La pantalla no cargó. Revisá que VIEWER_PARENT_ORIGINS del sandbox incluya este sitio.');
    assert.equal(applyViewerEvent('opening', note ? 'note' : 'open'), 'failed');
    assert.equal(applyViewerEvent('ready', 'note'), 'ready');
  });
});
