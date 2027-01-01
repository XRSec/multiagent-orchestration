/**
 * Purpose: Regression tests for A-218 managed child harness permissionMode inheritance and codemode DTO exposure.
 * Context: Verifies caller > parent conversation/thread runtimeConfig > child partner defaultPermissionMode > parent partner defaultPermissionMode > 'bypass'.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/a218-managed-harness-permission-inheritance.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { upsertThreadRuntimeConfig } from '../src/db/thread-runtime-config-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  buildInitialManagedHarnessRecord,
  buildManagedOpenSessionRequest,
  buildManagedChildArtifact,
  toManagedListItem,
  toManagedReadResult,
  toManagedSpawnResult,
} from '../src/orchestrator/managed-harness-helpers.ts';
import { prepareManagedSpawnContext, type PrepareManagedSpawnDeps } from '../src/orchestrator/managed-harness-reroute.ts';
import type { SpawnManagedHarnessInput } from '../src/contracts.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeChildPartner(rootDir: string, partnerId: string, defaultPermissionMode?: string): void {
  const dir = path.join(rootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.`, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: 'Test partner',
      nativeTools: ['Read', 'Bash'],
      ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
    }),
    'utf8',
  );
}

function setupFixture() {
  const tmpDir = makeTempDir('mbot-a218-perm-');
  const workspaceRoot = path.join(tmpDir, 'ws');
  const partnersRootDir = path.join(tmpDir, 'partners');
  const bundledPartnersDir = path.join(tmpDir, 'bundled');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(bundledPartnersDir, { recursive: true });

  const sqliteStore = new DaemonSqliteStore(path.join(tmpDir, 'daemon.sqlite'));
  cleanups.push(() => sqliteStore.close());

  sqliteStore.upsertPartner({
    partnerId: 'lead-parent',
    name: 'Lead Parent',
    description: 'Parent partner',
    defaultHarness: 'agy',
    defaultPermissionMode: 'default',
    modelTier: 'inherit',
    mainAgent: true,
    subagent: false,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'epoch-parent',
    updatedAt: '2027-01-01T00:00:00.000Z',
  });

  sqliteStore.upsertPartner({
    partnerId: 'noperm-parent',
    name: 'NoPerm Parent',
    description: 'Parent without defaultPermissionMode',
    defaultHarness: 'agy',
    modelTier: 'inherit',
    mainAgent: true,
    subagent: false,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'epoch-noperm',
    updatedAt: '2027-01-01T00:00:00.000Z',
  });

  writeChildPartner(partnersRootDir, 'child-accept', 'accept-edits');
  writeChildPartner(partnersRootDir, 'child-noperm');

  const deps: PrepareManagedSpawnDeps = {
    sqliteStore,
    workspaceRoot,
    partnersRootDir,
    bundledPartnersDir,
    listRuns: () => [],
  };

  return { sqliteStore, workspaceRoot, deps };
}

function createConv(
  sqliteStore: DaemonSqliteStore,
  id: string,
  cwd: string,
  partnerId: string,
  permissionMode?: 'default' | 'accept-edits' | 'auto' | 'bypass',
): void {
  const now = '2027-01-01T00:00:00.000Z';
  sqliteStore.createConversation({
    id,
    kind: 'group',
    title: id,
    replyMode: 'lead',
    cwd,
    keepAlive: false,
    dedicatedPartnerId: null,
    members: [{ conversationId: id, partnerId, harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    distillMode: 'off',
    ...(permissionMode ? { runtimeConfig: { permissionMode, updatedAt: now } } : {}),
    archivedAt: null,
    trashedAt: null,
    createdAt: now,
    updatedAt: now,
  });
}

function spawnRecordFor(deps: PrepareManagedSpawnDeps, input: SpawnManagedHarnessInput) {
  const ctx = prepareManagedSpawnContext(deps, input);
  const record = buildInitialManagedHarnessRecord(ctx.effectiveInput, ctx);
  const built = buildManagedChildArtifact({
    role: record.role,
    harness: record.harness,
    resolvedModel: record.resolvedModel,
    cwd: record.cwd,
    workspaceRoot: deps.workspaceRoot,
    partnerDef: ctx.partnerDef,
  });
  const openReq = buildManagedOpenSessionRequest({
    initial: record,
    input: ctx.effectiveInput,
    artifact: built.artifact,
    sessionMode: built.sessionMode,
    useDefaultAgent: built.useDefaultAgent,
    modelInfo: ctx.modelInfo,
  });
  return { record, openReq };
}

describe('A-218: Managed child harness permissionMode inheritance & exposure', () => {
  it('inherits parent conversation runtimeConfig permissionMode (Full Access bypass) before child/parent partner defaults', () => {
    const { sqliteStore, workspaceRoot, deps } = setupFixture();
    createConv(sqliteStore, 'conv-bypass', workspaceRoot, 'lead-parent', 'bypass');

    const { record, openReq } = spawnRecordFor(deps, {
      parentConversationId: 'conv-bypass',
      parentPartnerId: 'lead-parent',
      agentName: 'child-accept',
      prompt: 'Run verification script',
    });

    assert.equal(record.permissionMode, 'bypass');
    assert.equal(openReq.permissionMode, 'bypass');
    assert.equal(openReq.permissionPolicy, 'auto-allow');
    assert.equal(toManagedSpawnResult(record).permissionMode, 'bypass');
    assert.equal(toManagedReadResult(record, 5, 100, 100).permissionMode, 'bypass');
    assert.equal(toManagedListItem(record).permissionMode, 'bypass');
  });

  it('honors explicit caller permissionMode override over parent runtimeConfig bypass without weakening it', () => {
    const { sqliteStore, workspaceRoot, deps } = setupFixture();
    createConv(sqliteStore, 'conv-bypass', workspaceRoot, 'lead-parent', 'bypass');

    const { record, openReq } = spawnRecordFor(deps, {
      parentConversationId: 'conv-bypass',
      parentPartnerId: 'lead-parent',
      agentName: 'child-accept',
      permissionMode: 'accept-edits',
      prompt: 'Restricted edit only',
    });

    assert.equal(record.permissionMode, 'accept-edits');
    assert.equal(openReq.permissionMode, 'accept-edits');
    assert.equal(openReq.permissionPolicy, 'ask');
    assert.equal(toManagedSpawnResult(record).permissionMode, 'accept-edits');
    assert.equal(toManagedReadResult(record, 5, 100, 100).permissionMode, 'accept-edits');
  });

  it('inherits topic thread runtimeConfig permissionMode override before conversation runtimeConfig', () => {
    const { sqliteStore, workspaceRoot, deps } = setupFixture();
    createConv(sqliteStore, 'conv-topic', workspaceRoot, 'lead-parent', 'default');
    const { message: rootMsg } = sqliteStore.appendMessage({
      id: 'msg-root-1',
      streamSeq: 1,
      conversationId: 'conv-topic',
      senderKind: 'user',
      senderId: 'user',
      content: 'Start topic',
      createdAt: '2027-01-01T00:00:00.000Z',
    });
    const thread = sqliteStore.createThread({
      id: 'thread-bypass',
      conversationId: 'conv-topic',
      threadRootId: rootMsg.id,
      title: 'Bypass Topic',
      createdAt: '2027-01-01T00:00:00.000Z',
    });
    upsertThreadRuntimeConfig(sqliteStore.db, 'conv-topic', thread.id, {
      permissionMode: 'bypass',
      updatedAt: '2027-01-01T00:00:01.000Z',
    });

    const { record, openReq } = spawnRecordFor(deps, {
      parentConversationId: 'conv-topic',
      parentThreadId: thread.id,
      parentPartnerId: 'lead-parent',
      agentName: 'child-accept',
      prompt: 'Run inside bypass thread',
    });

    assert.equal(record.permissionMode, 'bypass');
    assert.equal(openReq.permissionPolicy, 'auto-allow');
  });

  it('falls back to child partner defaultPermissionMode, then parent partner defaultPermissionMode, then bypass', () => {
    const { sqliteStore, workspaceRoot, deps } = setupFixture();
    createConv(sqliteStore, 'conv-none-lead', workspaceRoot, 'lead-parent');
    createConv(sqliteStore, 'conv-none-noperm', workspaceRoot, 'noperm-parent');

    // 1) No parent runtimeConfig -> child partner defaultPermissionMode ('accept-edits')
    const childDefault = spawnRecordFor(deps, {
      parentConversationId: 'conv-none-lead',
      parentPartnerId: 'lead-parent',
      agentName: 'child-accept',
      prompt: 'Use child default',
    });
    assert.equal(childDefault.record.permissionMode, 'accept-edits');
    assert.equal(childDefault.openReq.permissionPolicy, 'ask');

    // 2) No parent runtimeConfig & no child default -> parent partner defaultPermissionMode ('default')
    const parentDefault = spawnRecordFor(deps, {
      parentConversationId: 'conv-none-lead',
      parentPartnerId: 'lead-parent',
      agentName: 'child-noperm',
      prompt: 'Use parent partner default',
    });
    assert.equal(parentDefault.record.permissionMode, 'default');
    assert.equal(parentDefault.openReq.permissionPolicy, 'ask');

    // 3) No parent runtimeConfig, no child default, no parent partner default -> 'bypass'
    const finalFallback = spawnRecordFor(deps, {
      parentConversationId: 'conv-none-noperm',
      parentPartnerId: 'noperm-parent',
      agentName: 'child-noperm',
      prompt: 'Use final bypass fallback',
    });
    assert.equal(finalFallback.record.permissionMode, 'bypass');
    assert.equal(finalFallback.openReq.permissionPolicy, 'auto-allow');
  });
});
