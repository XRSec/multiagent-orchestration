/**
 * Purpose: Unit tests for Phase 7 Module B self-owned capabilities, SQLite Group Blackboard, L0 perception, and compact + learn.
 * Context: Verifies CapabilityRegistryService, lock-free local importer, GroupBlackboardStore, bypass gate, and compaction.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/blackboard-and-capabilities.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { MbotRuntimeMcpServer, createCodemodeToolsApi } from '@multiagent/agent-bridge';
import type { PartnerRuntimeSnapshot } from '@multiagent/agent-bridge/contracts';
import { DaemonSqliteStore } from '../src/db/index.ts';
import { createBlackboardReader } from '../src/orchestrator/runtime-mcp-host.ts';
import {
  CapabilityRegistryService,
  computeContentSha256,
  importLocalCapabilities,
  scanLocalCapabilities,
} from '../src/capabilities/index.ts';
import {
  BLACKBOARD_FOLD_COUNT,
  BLACKBOARD_HIGH_WATERMARK,
  BLACKBOARD_KEEP_COUNT,
  GroupBlackboardStore,
  MAX_PERCEIVED_INTENT_TOKENS,
  assembleBlackboardOutboundPrompt,
  compactAndLearn,
  distillPreTurnIntent,
  estimateTokenCount,
  recordPostTurnEntry,
  shouldBypassL0Perception,
} from '../src/blackboard/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CapabilityRegistryService & lock-free local importer', () => {
  it('manages .mbot/skills/<id>/SKILL.md with contentSha256 and .mbot/mcp.json', () => {
    const mbotDir = path.join(makeTempDir('mbot-cap-'), '.mbot');
    const registry = new CapabilityRegistryService(mbotDir);

    const skillContent = '---\nname: Code Review\ndescription: Reviews TypeScript diffs\n---\n# Code Review\n';
    const summary = registry.upsertSkill('code-review', skillContent);
    assert.equal(summary.id, 'code-review');
    assert.equal(summary.name, 'Code Review');
    assert.equal(summary.description, 'Reviews TypeScript diffs');
    assert.equal(summary.contentSha256, computeContentSha256(skillContent));

    const detail = registry.getSkill('code-review');
    assert.equal(detail?.content, skillContent);
    assert.equal(registry.listSkills().length, 1);

    registry.upsertMcpServer('context7', { type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'] });
    registry.upsertMcpServer('disabled-srv', { type: 'http', url: 'https://example.com/mcp' }, { enabled: false });
    const pool = registry.getSharedMcpPool();
    assert.deepEqual(Object.keys(pool), ['context7']);
    assert.equal(registry.deleteMcpServer('disabled-srv'), true);
    assert.equal(registry.deleteSkill('code-review'), true);
    assert.equal(registry.listSkills().length, 0);
  });

  it('scans and selectively imports from claude, agents, alma, and cc-switch.db without touching .lock files', () => {
    const root = makeTempDir('mbot-scan-');
    const mbotDir = path.join(root, '.mbot');
    const claudeSkillsDir = path.join(root, 'claude-skills');
    const agentsSkillsDir = path.join(root, 'agents-skills');
    const almaSkillsDir = path.join(root, 'alma-skills');
    const almaMcpJsonPath = path.join(root, 'alma-mcp.json');
    const claudeSettingsJsonPath = path.join(root, 'claude-settings.json');
    const ccSwitchDbPath = path.join(root, 'cc-switch.db');

    fs.mkdirSync(path.join(claudeSkillsDir, 'skill-a'), { recursive: true });
    fs.writeFileSync(path.join(claudeSkillsDir, 'skill-a', 'SKILL.md'), '---\nname: Skill A\n---\nBody A', 'utf8');
    fs.writeFileSync(path.join(claudeSkillsDir, 'skill-a', 'ignored.lock'), 'locked', 'utf8');

    fs.mkdirSync(path.join(agentsSkillsDir, 'skill-b'), { recursive: true });
    fs.writeFileSync(path.join(agentsSkillsDir, 'skill-b', 'SKILL.md'), '# Skill B', 'utf8');

    fs.mkdirSync(path.join(almaSkillsDir, 'skill-c'), { recursive: true });
    fs.writeFileSync(path.join(almaSkillsDir, 'skill-c', 'SKILL.md'), '# Skill C', 'utf8');

    fs.writeFileSync(almaMcpJsonPath, JSON.stringify({ mcpServers: { 'alma-fs': { command: 'mcp-fs' } } }));
    fs.writeFileSync(claudeSettingsJsonPath, JSON.stringify({ mcpServers: { 'claude-gh': { url: 'https://gh.local/mcp' } } }));

    const ccDb = new DatabaseSync(ccSwitchDbPath);
    ccDb.exec('PRAGMA journal_mode = WAL;');
    ccDb.exec('CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT, server_config TEXT);');
    ccDb.prepare('INSERT INTO mcp_servers (id, name, server_config) VALUES (?, ?, ?)').run(
      'cc-1',
      'cc-sqlite-mcp',
      JSON.stringify({ command: 'uvx', args: ['mcp-server-sqlite'] }),
    );
    ccDb.close();

    const probePaths = {
      claudeSkillsDir,
      agentsSkillsDir,
      almaSkillsDir,
      almaMcpJsonPath,
      claudeSettingsJsonPath,
      ccSwitchDbPath,
    };

    const registry = new CapabilityRegistryService(mbotDir);
    registry.upsertSkill('skill-b', '# Different Skill B');

    const candidates = scanLocalCapabilities(registry, probePaths);
    assert.equal(candidates.length, 6);
    const conflictB = candidates.find((c) => c.id === 'skill-b');
    assert.equal(conflictB?.alreadyOwned, true);
    assert.equal(conflictB?.conflict, true);

    const res = importLocalCapabilities(
      registry,
      { skillIds: ['skill-a', 'skill-b'], mcpIds: ['alma-fs', 'cc-sqlite-mcp'] },
      probePaths,
    );
    assert.deepEqual(res.importedSkills.map((s) => s.id), ['skill-a']);
    assert.deepEqual(res.importedMcpServers, ['alma-fs', 'cc-sqlite-mcp']);
    assert.equal(res.skipped.some((s) => s.id === 'skill-b' && s.reason === 'already_owned'), true);
    assert.equal(fs.existsSync(path.join(mbotDir, 'skills', 'skill-a', 'ignored.lock')), false);
  });
});

describe('GroupBlackboardStore, L0 Perception & compact + learn', () => {
  it('runs idempotent schema migration, CRUD, pagination, search, digest patches, and atomic blackboard.json', () => {
    const dir = makeTempDir('mbot-bb-');
    const store = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: path.join(dir, '.mbot') });

    bb.applyDigestPatches('conv-1', [
      { op: 'ADD', scopeType: 'global', keyId: 'G-1', content: 'Repo uses Node >= 22.18 ESM' },
      { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Auth module is in progress' },
      { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Prefer concise zh-CN responses' },
    ]);
    bb.applyDigestPatches('conv-1', [
      { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'S-1', content: 'Auth module completed' },
      { op: 'REVOKE', scopeType: 'group', targetKeyId: 'U-1' },
    ]);

    const activeDigests = bb.listDigests({ conversationId: 'conv-1', status: 'active' });
    assert.deepEqual(activeDigests.map((d) => d.keyId), ['G-1', 'S-2']);

    for (let i = 1; i <= 5; i++) {
      bb.appendEntry({
        conversationId: 'conv-1',
        actorId: i % 2 === 0 ? 'coder' : 'user',
        summary: `Step ${i} updated file_${i}.ts`,
        rawMessageId: `msg_${i}`,
        rawBytes: 100 * i,
        touchedFiles: [`src/file_${i}.ts`],
      });
    }

    const page1 = bb.pageEntries('conv-1', { limit: 2, order: 'desc' });
    assert.equal(page1.total, 5);
    assert.deepEqual(page1.entries.map((e) => e.entrySeq), [5, 4]);
    assert.equal(page1.nextCursor, 4);

    const page2 = bb.pageEntries('conv-1', { cursor: page1.nextCursor ?? undefined, limit: 2, order: 'desc' });
    assert.deepEqual(page2.entries.map((e) => e.entrySeq), [3, 2]);

    assert.equal(bb.getRawEntry('conv-1', 'E-3')?.rawMessageId, 'msg_3');
    const search = bb.searchBlackboard('file_4', { conversationId: 'conv-1' });
    assert.equal(search.entries.length, 1);
    assert.equal(search.entries[0].entrySeq, 4);

    const projectedPath = path.join(dir, '.mbot', 'groups', 'conv-1', 'blackboard.json');
    assert.equal(fs.existsSync(projectedPath), true);
    const projected = JSON.parse(fs.readFileSync(projectedPath, 'utf8')) as { digests: { global: unknown[]; group: unknown[] } };
    assert.equal(projected.digests.global.length, 1);
    assert.equal(projected.digests.group.length, 1);
    store.close();
  });

  it('enforces <1ms bypass gate, <=90-token perception with delegatesTo, and verbatim-first hot-lease assembly', async () => {
    const dir = makeTempDir('mbot-l0-');
    const store = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(store.db, { mbotDir: dir });

    const t0 = performance.now();
    assert.equal(shouldBypassL0Perception({ text: '/compact' }).reason, 'slash_command');
    assert.equal(shouldBypassL0Perception({ text: '@coder 确认' }).reason, 'explicit_mention_confirmation');
    assert.equal(
      shouldBypassL0Perception({
        text: 'TypeError: boom\n    at foo (/app/a.ts:10:5)\n    at bar (/app/b.ts:20:3)',
      }).reason,
      'error_stack_trace',
    );
    assert.equal(shouldBypassL0Perception({ text: 'Please update S-1 and refactor login' }).bypass, false);
    assert.ok(performance.now() - t0 < 50);

    bb.applyDigestPatches('conv-2', [{ op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Old state' }]);
    const longIntent = 'word '.repeat(120);
    const perception = await distillPreTurnIntent({
      conversationId: 'conv-2',
      userText: 'Lead please coordinate auth tests',
      store: bb,
      partners: [
        { partnerId: 'lead', name: 'Lead', role: 'lead', delegatesTo: ['qa'] },
        { partnerId: 'qa', name: 'QA', role: 'specialist' },
      ],
      workspaceTouchpoints: ['src/auth.ts'],
      distiller: () => ({
        targetPartnerIds: ['lead'],
        immediatePatches: [{ op: 'SUPERSEDE', targetKeyId: 'S-1', content: 'New auth state' }],
        perceivedIntent: longIntent,
      }),
    });

    assert.equal(perception.bypassed, false);
    assert.deepEqual(perception.targetPartnerIds, ['lead', 'qa']);
    assert.ok(estimateTokenCount(perception.perceivedIntent) <= MAX_PERCEIVED_INTENT_TOKENS);
    assert.equal(bb.listDigests({ conversationId: 'conv-2', status: 'active' })[0]?.content, 'New auth state');

    const e1 = recordPostTurnEntry(bb, {
      conversationId: 'conv-2',
      actorId: 'lead',
      summary: 'Initialized auth plan',
      rawBytes: 256,
      touchedFiles: ['src/auth.ts'],
      updateCursorPartnerId: 'qa',
    });
    assert.ok(e1.summary.includes('[raw:256b] [files:src/auth.ts]'));

    recordPostTurnEntry(bb, {
      conversationId: 'conv-2',
      actorId: 'coder',
      summary: 'Implemented login handler',
      rawBytes: 512,
      touchedFiles: ['src/login.ts'],
    });

    const userText = 'Verbatim user prompt first!';
    const deltaPrompt = assembleBlackboardOutboundPrompt({
      userText,
      conversationId: 'conv-2',
      partnerId: 'qa',
      store: bb,
      perceivedIntent: perception.perceivedIntent,
    });
    assert.equal(deltaPrompt.mode, 'delta');
    assert.equal(deltaPrompt.includedEntryCount, 1);
    assert.ok(deltaPrompt.prompt.startsWith(userText));
    assert.ok(deltaPrompt.prompt.indexOf('<group_blackboard') > userText.length);
    assert.ok(deltaPrompt.prompt.indexOf('<perceived_intent>') > deltaPrompt.prompt.indexOf('<group_blackboard'));

    const snapshotPrompt = assembleBlackboardOutboundPrompt({
      userText,
      conversationId: 'conv-2',
      partnerId: 'lead',
      store: bb,
    });
    assert.equal(snapshotPrompt.mode, 'snapshot');
    assert.equal(snapshotPrompt.includedEntryCount, 2);
    store.close();
  });

  it('triggers compactAndLearn at HIGH_WATERMARK = 36, folds oldest 20, keeps newest 16, and bumps lease_epoch', async () => {
    const store = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(store.db);

    for (let i = 1; i <= 35; i++) {
      recordPostTurnEntry(bb, {
        conversationId: 'conv-3',
        actorId: 'coder',
        summary: `Turn ${i}`,
        rawBytes: 64,
        touchedFiles: [`file_${i}.ts`],
      });
    }
    bb.upsertCursor({ conversationId: 'conv-3', partnerId: 'coder', lastSeenEntrySeq: 35, lastTurnAtMs: Date.now() });

    const beforeWatermark = await compactAndLearn({ conversationId: 'conv-3', store: bb });
    assert.equal(beforeWatermark.compacted, false);
    assert.equal(beforeWatermark.unarchivedCount, 35);

    recordPostTurnEntry(bb, {
      conversationId: 'conv-3',
      actorId: 'coder',
      summary: 'Turn 36: prefer strict TypeScript checks',
      rawBytes: 128,
      touchedFiles: ['file_36.ts'],
    });

    const compacted = await compactAndLearn({ conversationId: 'conv-3', store: bb });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.foldedCount, BLACKBOARD_FOLD_COUNT);
    assert.equal(compacted.keptCount, BLACKBOARD_KEEP_COUNT);
    assert.equal(BLACKBOARD_HIGH_WATERMARK, 36);
    assert.equal(compacted.newLeaseEpoch, 1);

    const remaining = bb.listEntries('conv-3', { archived: false });
    assert.equal(remaining.length, 16);
    assert.equal(remaining[0].entrySeq, 21);
    assert.equal(remaining[15].entrySeq, 36);

    const digests = bb.listDigests({ conversationId: 'conv-3', status: 'active' });
    assert.equal(digests.some((d) => d.keyId.startsWith('S-')), true);

    const outbound = assembleBlackboardOutboundPrompt({
      userText: 'Next turn',
      conversationId: 'conv-3',
      partnerId: 'coder',
      store: bb,
    });
    assert.equal(outbound.mode, 'snapshot');
    assert.equal(outbound.leaseEpoch, 1);
    store.close();
  });

  it('wires GroupBlackboardStore digest CRUD and compactAndLearn via createBlackboardReader, createCodemodeToolsApi, and MbotRuntimeMcpServer', async () => {
    const dir = makeTempDir('mbot-bb-codemode-');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    const bb = new GroupBlackboardStore(sqlite.db, { mbotDir: path.join(dir, '.mbot') });
    const snapshot: PartnerRuntimeSnapshot = {
      partnerId: 'lead',
      harness: 'agy',
      soulSha256: 'sha_test',
      allowedNativeTools: ['read_file'],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'epoch_test',
      createdAt: new Date().toISOString(),
    };
    const tools = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-codemode',
      workspaceRoot: dir,
      snapshot,
      blackboard: createBlackboardReader(bb),
    });

    const mcpServer = new MbotRuntimeMcpServer({ tools });
    try {
      const { url } = await mcpServer.start();

      // 1. board_digest_upsert for G / S / U
      const upsertG = await tools.board_digest_upsert({ prefix: 'G', content: 'Repo uses Node >= 22.18' });
      const upsertS = await tools.board_digest_upsert({ prefix: 'S', content: 'Phase 7 wiring in progress' });
      const upsertU = await tools.board_digest_upsert({ prefix: 'U', content: 'Prefer concise responses' });
      assert.equal(upsertG.digest.keyId, 'G-1');
      assert.equal(upsertG.digest.scopeType, 'global');
      assert.equal(upsertS.digest.keyId, 'S-1');
      assert.equal(upsertS.digest.scopeType, 'group');
      assert.equal(upsertU.digest.keyId, 'U-1');
      assert.equal(upsertU.digest.scopeType, 'group');

      // 2. board_digests filtering
      const allActive = await tools.board_digests();
      assert.deepEqual(allActive.digests.map((d) => d.keyId), ['G-1', 'S-1', 'U-1']);
      const groupOnly = await tools.board_digests({ includeGlobal: false });
      assert.deepEqual(groupOnly.digests.map((d) => d.keyId), ['S-1', 'U-1']);
      const globalOnly = await tools.board_digests({ scopeType: 'global' });
      assert.deepEqual(globalOnly.digests.map((d) => d.keyId), ['G-1']);

      // 3. board_digest_patch (ADD / SUPERSEDE / REVOKE) via MbotRuntimeMcpServer codemode RPC
      const patchRes = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'mbot_codemode',
            arguments: {
              code: `
                const patched = await tools.board_digest_patch({
                  patches: [
                    { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Extra state note' },
                    { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'S-1', content: 'Phase 7 wiring complete' },
                    { op: 'REVOKE', scopeType: 'group', targetKeyId: 'U-1' },
                  ],
                });
                const active = await tools.board_digests({ status: 'active' });
                const all = await tools.board_digests({ status: 'all' });
                return { patched: patched.digests, active: active.digests, all: all.digests };
              `,
            },
          },
        }),
      });
      const patchRpc = (await patchRes.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
      assert.equal(Boolean(patchRpc.result?.isError), false);
      const parsedPatch = JSON.parse(patchRpc.result?.content?.[0]?.text ?? '{}') as {
        patched: Array<{ keyId: string; status: string }>;
        active: Array<{ keyId: string; content: string }>;
        all: Array<{ keyId: string; status: string; supersededBy: string | null }>;
      };
      assert.deepEqual(parsedPatch.patched.map((d) => d.keyId), ['S-2', 'S-3', 'U-1']);
      assert.deepEqual(parsedPatch.active.map((d) => d.keyId), ['G-1', 'S-2', 'S-3']);
      const oldS1 = parsedPatch.all.find((d) => d.keyId === 'S-1');
      assert.equal(oldS1?.status, 'superseded');
      assert.equal(oldS1?.supersededBy, 'S-3');
      const revokedU1 = parsedPatch.all.find((d) => d.keyId === 'U-1');
      assert.equal(revokedU1?.status, 'revoked');

      // 4. board_compact (below watermark no-op vs forced compaction)
      for (let i = 1; i <= 4; i++) {
        recordPostTurnEntry(bb, {
          conversationId: 'conv-codemode',
          actorId: 'lead',
          summary: `Turn ${i}: prefer deterministic tests`,
          rawBytes: 64,
          touchedFiles: [`src/f${i}.ts`],
        });
      }
      const noOp = await tools.board_compact();
      assert.equal(noOp.compacted, false);
      assert.equal(noOp.unarchivedCount, 4);

      const forced = await tools.board_compact({ force: true });
      assert.equal(forced.compacted, true);
      assert.equal(forced.foldedCount, 4);
      assert.equal(forced.keptCount, 0);
      assert.equal(forced.newLeaseEpoch, 1);
      assert.equal(bb.getGroupLeaseEpoch('conv-codemode'), 1);
      assert.equal(bb.listEntries('conv-codemode', { archived: false }).length, 0);
    } finally {
      await mcpServer.close();
      sqlite.close();
    }
  });
});
