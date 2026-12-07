/**
 * Purpose: Unit tests for Import Modal flex-scroll CSS invariants and importScan sync on conversation trash/restore/delete/emptyTrash.
 * Context: Verifies that deleting/trashing conversations clears stale alreadyImported/importedConversationId flags and refreshes importScan.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui test` (node --test).
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, erasableSyntaxOnly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { resolveCandidateConversationId } from '../src/features/import/importModalModel.ts';
import { createInitialDaemonState, type DaemonState } from '../src/store/daemonState.ts';
import type { StoreRuntime } from '../src/store/daemonSse.ts';
import { buildPhase6Actions } from '../src/store/daemonStorePhase6.ts';
import type { ConversationRecord, ImportScanResult, ImportSessionCandidate } from '../src/types/index.ts';

function makeCandidate(overrides: Partial<ImportSessionCandidate> = {}): ImportSessionCandidate {
  return {
    key: 'antigravity::ext-1',
    source: 'antigravity',
    sourceCategory: 'antigravity',
    sourceLabel: 'Antigravity',
    externalId: 'ext-1',
    title: 'Imported Session',
    cwd: '/tmp/project',
    displayPath: '/tmp/project',
    groupKey: '/tmp/project',
    groupName: 'project',
    detectedAgent: null,
    useDefaultAgent: true,
    model: 'gemini-2.5-pro',
    stepCount: 4,
    updatedAt: '2026-12-03T00:00:00Z',
    alreadyImported: true,
    importedConversationId: 'conv-1',
    ...overrides,
  };
}

function makeConversation(id: string, externalId: string, trashedAt: string | null = null): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: `Conv ${id}`,
    replyMode: 'all',
    cwd: '/tmp/project',
    members: [],
    keepAlive: false,
    createdAt: '2026-12-03T00:00:00Z',
    updatedAt: '2026-12-03T00:00:00Z',
    archivedAt: null,
    trashedAt,
    meta: { importedFrom: { source: 'antigravity', externalId } },
  };
}

function makeTestRuntime(
  initial: DaemonState,
  client: Partial<DaemonApiClient>,
): { rt: StoreRuntime; refreshCalls: number } {
  let state = initial;
  const tracker = { refreshCalls: 0 };
  const rt: StoreRuntime = {
    getClient: () => client as DaemonApiClient,
    setClient: () => {},
    getState: () => state,
    setState: (updater) => {
      state = updater(state);
    },
    connectSse: () => {},
    disconnectSse: () => {},
    loadConversationScope: async () => {},
    refreshImportScan: async () => {
      tracker.refreshCalls += 1;
      return state.importScan;
    },
  };
  return {
    rt,
    get refreshCalls() {
      return tracker.refreshCalls;
    },
  };
}

test('importScan clears alreadyImported and importedConversationId on trash, permanent delete, and emptyConversationTrash', async () => {
  const conv1 = makeConversation('conv-1', 'ext-1');
  const conv2 = makeConversation('conv-2', 'ext-2');
  const initialScan: ImportScanResult = {
    candidates: [
      makeCandidate({ key: 'antigravity::ext-1', externalId: 'ext-1', alreadyImported: true, importedConversationId: 'conv-1' }),
      makeCandidate({ key: 'antigravity::ext-2', externalId: 'ext-2', alreadyImported: true, importedConversationId: 'conv-2' }),
    ],
    sources: [{ id: 'antigravity', label: 'Antigravity', count: 2 }],
    scannedAt: '2026-12-03T00:00:00Z',
  };

  const state: DaemonState = {
    ...createInitialDaemonState(),
    conversations: [conv1, conv2],
    importScan: initialScan,
  };

  const client: Partial<DaemonApiClient> = {
    updateConversation: async (id, patch) => {
      const base = state.conversations.find((c) => c.id === id) ?? conv1;
      return { ...base, trashedAt: patch.trashed ? '2026-12-03T01:00:00Z' : null };
    },
    deleteConversation: async (id) => ({ deletedId: id, mode: 'permanent' }),
    emptyConversationTrash: async () => ({ purgedCount: 1, purgedIds: ['conv-1'] }),
  };

  const harness = makeTestRuntime(state, client);
  const actions = buildPhase6Actions(harness.rt);

  await actions.trashConversation('conv-1');
  let cand1 = harness.rt.getState().importScan?.candidates.find((c) => c.externalId === 'ext-1');
  assert.equal(cand1?.alreadyImported, false);
  assert.equal(cand1?.importedConversationId, null);
  assert.equal(harness.refreshCalls, 1);

  await actions.restoreConversation('conv-1');
  cand1 = harness.rt.getState().importScan?.candidates.find((c) => c.externalId === 'ext-1');
  assert.equal(cand1?.alreadyImported, true);
  assert.equal(cand1?.importedConversationId, 'conv-1');
  assert.equal(harness.refreshCalls, 2);

  await actions.deleteConversation('conv-2', { permanent: true });
  const cand2 = harness.rt.getState().importScan?.candidates.find((c) => c.externalId === 'ext-2');
  assert.equal(cand2?.alreadyImported, false);
  assert.equal(cand2?.importedConversationId, null);
  assert.equal(harness.refreshCalls, 3);

  await actions.trashConversation('conv-1');
  await actions.emptyConversationTrash();
  cand1 = harness.rt.getState().importScan?.candidates.find((c) => c.externalId === 'ext-1');
  assert.equal(cand1?.alreadyImported, false);
  assert.equal(cand1?.importedConversationId, null);
  assert.equal(harness.refreshCalls, 5);
});

test('resolveCandidateConversationId ignores trashed conversations', () => {
  const cand = makeCandidate({ alreadyImported: false, importedConversationId: null });
  const trashed = makeConversation('conv-1', 'ext-1', '2026-12-03T01:00:00Z');
  assert.equal(resolveCandidateConversationId(cand, [trashed], {}), null);

  const active = makeConversation('conv-1', 'ext-1', null);
  assert.equal(resolveCandidateConversationId(cand, [active], {}), 'conv-1');
});

test('importModal.css enforces flex-shrink: 0 on groups/rows and min-height: 0 on scroll body', () => {
  const cssPath = path.resolve(import.meta.dirname, '../src/features/import/importModal.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(css, /\.mbot-imp-body\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/s);
  assert.match(css, /\.mbot-imp-group\s*\{[^}]*flex-shrink:\s*0;/s);
  assert.match(css, /\.mbot-imp-group__header\s*\{[^}]*flex-shrink:\s*0;/s);
  assert.match(css, /\.mbot-imp-row\s*\{[^}]*flex-shrink:\s*0;/s);
});
