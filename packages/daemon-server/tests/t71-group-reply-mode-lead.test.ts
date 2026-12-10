/**
 * Purpose: Unit and HTTP integration tests for Track T71 Part A group replyMode `'lead'` routing and defaults.
 * Context: Verifies selectConversationTargets('lead' | 'mentioned' | 'all'), coordinator defaults, bundled-groups JSONs, and PATCH /group-settings persistence.
 * Exports/Usage: Executed via `node --experimental-strip-types --test packages/daemon-server/tests/t71-group-reply-mode-lead.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ConversationMemberRecord, ConversationRecord } from '../src/contracts.ts';
import { createMbotDaemon } from '../src/index.ts';
import { selectConversationTargets } from '../src/orchestrator/conversation-runtime-helpers.ts';

const BUNDLED_GROUPS_DIR = path.resolve(import.meta.dirname, '../bundled-groups');
const BUNDLED_GROUP_FILES = [
  'aura-dev.json',
  'castor-dev.json',
  'cem-dev.json',
  'cross-collab.json',
  'intel-center.json',
  'mbot-core.json',
  'ops-hub.json',
  'quant-research.json',
  'screen-remote.json',
  'tunnelflow-dev.json',
] as const;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeMember(
  partnerId: string,
  role: ConversationMemberRecord['role'],
  position: number,
): ConversationMemberRecord {
  return {
    conversationId: 'conv_t71',
    partnerId,
    harness: 'agy',
    role,
    position,
    lastSeenSeq: 0,
  };
}

function makeGroupConversation(
  replyMode: ConversationRecord['replyMode'],
  members: ConversationMemberRecord[],
  kind: ConversationRecord['kind'] = 'group',
): ConversationRecord {
  const now = '2026-12-09T00:00:00.000Z';
  return {
    id: 'conv_t71',
    kind,
    title: 'T71 Group',
    replyMode,
    cwd: os.tmpdir(),
    keepAlive: false,
    members,
    archivedAt: null,
    trashedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t71-lead-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const bundledGroupsDir = path.join(root, 'empty-bundled-groups');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(bundledGroupsDir, { recursive: true });
  return { root, stateDir, partnersRootDir, bundledGroupsDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function writePartnerManifest(partnersRootDir: string, partnerId: string): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: `Test partner ${partnerId}`,
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`);
}

async function apiJson<T>(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown>; data?: T }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, data: json.data as T | undefined };
}

describe('Track T71 Part A: Group replyMode "lead" routing & defaults', () => {
  it('selectConversationTargets routes replyMode="lead" to lead only, falls back to members[0], and handles empty members', () => {
    const lead = makeMember('lead-orchestrator', 'lead', 1);
    const specA = makeMember('spec-a', 'specialist', 0);
    const specB = makeMember('spec-b', 'specialist', 2);

    // 1. No mentions -> wakes ONLY role === 'lead' (even if not members[0]), skips specialists
    const convWithLead = makeGroupConversation('lead', [specA, lead, specB]);
    const leadResult = selectConversationTargets(convWithLead, []);
    assert.deepEqual(
      leadResult.targets.map((m) => m.partnerId),
      ['lead-orchestrator'],
    );
    assert.deepEqual(
      leadResult.skipped.map((m) => m.partnerId),
      ['spec-a', 'spec-b'],
    );

    // 2. No role === 'lead' -> falls back to members[0]
    const convNoLead = makeGroupConversation('lead', [
      makeMember('first-spec', 'specialist', 0),
      makeMember('second-spec', 'specialist', 1),
    ]);
    const fallbackResult = selectConversationTargets(convNoLead, []);
    assert.deepEqual(
      fallbackResult.targets.map((m) => m.partnerId),
      ['first-spec'],
    );
    assert.deepEqual(
      fallbackResult.skipped.map((m) => m.partnerId),
      ['second-spec'],
    );

    // 3. Empty members -> empty targets & skipped
    const emptyResult = selectConversationTargets(makeGroupConversation('lead', []), []);
    assert.deepEqual(emptyResult, { targets: [], skipped: [] });

    // 4. Explicit @specialist mention -> wakes ONLY the mentioned specialist, NOT lead
    const mentionResult = selectConversationTargets(convWithLead, ['spec-b']);
    assert.deepEqual(
      mentionResult.targets.map((m) => m.partnerId),
      ['spec-b'],
    );
    assert.deepEqual(
      mentionResult.skipped.map((m) => m.partnerId),
      ['spec-a', 'lead-orchestrator'],
    );

    // 5. replyMode="mentioned" with no mentions -> wakes nobody
    const mentionedResult = selectConversationTargets(makeGroupConversation('mentioned', [lead, specA]), []);
    assert.deepEqual(mentionedResult.targets, []);
    assert.deepEqual(
      mentionedResult.skipped.map((m) => m.partnerId),
      ['lead-orchestrator', 'spec-a'],
    );

    // 6. Legacy replyMode="all" and DM keep existing behavior
    const allResult = selectConversationTargets(makeGroupConversation('all', [lead, specA]), []);
    assert.deepEqual(
      allResult.targets.map((m) => m.partnerId),
      ['lead-orchestrator', 'spec-a'],
    );
    assert.deepEqual(allResult.skipped, []);

    const dmResult = selectConversationTargets(makeGroupConversation('lead', [specA], 'dm'), []);
    assert.deepEqual(
      dmResult.targets.map((m) => m.partnerId),
      ['spec-a'],
    );
    assert.deepEqual(dmResult.skipped, []);

    // 7. Dedicated partner solo chat (even legacy kind="group" + replyMode="mentioned") never requires @mention
    const legacyDedicated: ConversationRecord = {
      ...makeGroupConversation('mentioned', [makeMember('default', 'lead', 0)], 'group'),
      dedicatedPartnerId: 'default',
    };
    const dedicatedResult = selectConversationTargets(legacyDedicated, []);
    assert.deepEqual(
      dedicatedResult.targets.map((m) => m.partnerId),
      ['default'],
    );
    assert.deepEqual(dedicatedResult.skipped, []);
  });

  it('declares replyMode="lead" in all 5 bundled-groups/*.json templates', () => {
    const actualFiles = fs.readdirSync(BUNDLED_GROUPS_DIR).filter((f) => f.endsWith('.json')).sort();
    assert.deepEqual(actualFiles, [...BUNDLED_GROUP_FILES]);
    for (const file of BUNDLED_GROUP_FILES) {
      const parsed = JSON.parse(fs.readFileSync(path.join(BUNDLED_GROUPS_DIR, file), 'utf8')) as {
        id: string;
        replyMode: string;
      };
      assert.equal(parsed.replyMode, 'lead', `Expected ${file} (${parsed.id}) to declare replyMode="lead"`);
    }
  });

  it('defaults new group to "lead", new DM to "all", and persists "lead"/"mentioned" via PATCH /group-settings', async () => {
    const sb = createSandbox();
    writePartnerManifest(sb.partnersRootDir, 'lead-bot');
    writePartnerManifest(sb.partnersRootDir, 'worker-bot');

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: sb.dbPath,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      bundledGroupsDir: sb.bundledGroupsDir,
      workspaceRoot: sb.root,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
      registerAgentsJson: 'none',
    });

    try {
      const addr = await daemon.start();

      // Default replyMode for new group without replyMode -> 'lead'
      const newGroup = await daemon.service.createConversation({
        kind: 'group',
        title: 'Default Lead Group',
        cwd: sb.root,
        members: [
          { partnerId: 'lead-bot', role: 'lead' },
          { partnerId: 'worker-bot', role: 'specialist' },
        ],
      });
      assert.equal(newGroup.replyMode, 'lead');

      // Default replyMode for new DM without replyMode -> 'all'
      const newDm = await daemon.service.createConversation({
        kind: 'dm',
        title: 'Default DM',
        cwd: sb.root,
        members: [{ partnerId: 'lead-bot', role: 'lead' }],
      });
      assert.equal(newDm.replyMode, 'all');

      // PATCH /api/conversations/:id/group-settings persists 'mentioned' then 'lead'
      const patchMentioned = await apiJson<ConversationRecord>(
        addr.baseUrl,
        'PATCH',
        `/api/conversations/${newGroup.id}/group-settings`,
        { replyMode: 'mentioned' },
      );
      assert.equal(patchMentioned.status, 200);
      assert.equal(patchMentioned.data?.replyMode, 'mentioned');

      const fetchedMentioned = await apiJson<ConversationRecord>(
        addr.baseUrl,
        'GET',
        `/api/conversations/${newGroup.id}`,
      );
      assert.equal(fetchedMentioned.status, 200);
      assert.equal(fetchedMentioned.data?.replyMode, 'mentioned');

      const patchLead = await apiJson<ConversationRecord>(
        addr.baseUrl,
        'PATCH',
        `/api/conversations/${newGroup.id}/group-settings`,
        { replyMode: 'lead' },
      );
      assert.equal(patchLead.status, 200);
      assert.equal(patchLead.data?.replyMode, 'lead');

      const fetchedLead = await apiJson<ConversationRecord>(
        addr.baseUrl,
        'GET',
        `/api/conversations/${newGroup.id}`,
      );
      assert.equal(fetchedLead.status, 200);
      assert.equal(fetchedLead.data?.replyMode, 'lead');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
