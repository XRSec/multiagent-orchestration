/**
 * Purpose: Unit and coordinator integration tests for Track T77 Part B.2 dynamic <group_roster> formatting and fingerprint-gated injection.
 * Context: Verifies group-roster-formatter.ts, perception-distiller.ts roster slot, blackboard-coordinator-helpers.ts, and BlackboardCoordinator.assembleOutboundPrompt.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t77-group-roster.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import {
  formatGroupRoster,
  resolveGatedRosterBlock,
  selectRosterBlockForTurn,
  type GroupRosterMemberInfo,
} from '../src/blackboard/group-roster-formatter.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import type { DispatchJobRecord } from '../src/contracts-dispatch.ts';
import type { RegisteredPartnerRecord } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try { fn?.(); } catch { /* ignore */ }
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t77-roster-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeJob(overrides: Partial<DispatchJobRecord> & Pick<DispatchJobRecord, 'id' | 'targetPartnerId' | 'status'>): DispatchJobRecord {
  const now = new Date().toISOString();
  return {
    conversationId: 'conv-group',
    threadId: null,
    cwd: '/tmp/repo',
    parentPartnerId: 'lead',
    targetKind: 'partner',
    runId: null,
    mode: 'write',
    writePaths: [],
    delivery: 'new',
    title: 'Job title',
    brief: 'Job brief',
    affairKey: null,
    waveId: null,
    wakePolicy: 'each',
    blockedByJobIds: [],
    priority: 0,
    resultSummary: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  };
}

function makePartner(id: string, overrides: Partial<RegisteredPartnerRecord> = {}): RegisteredPartnerRecord {
  return {
    partnerId: id,
    name: `Partner ${id}`,
    description: `Role description for ${id}`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: ['read_file'],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha-${id}`,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Track T77 Part B.2: Dynamic <group_roster> Formatter & Fingerprint Gate', () => {
  it('returns null for 0-1 members or non-group conversations', () => {
    const oneMember: GroupRosterMemberInfo[] = [
      { partnerId: 'solo', role: 'lead', name: 'Solo' },
    ];
    const twoMembers: GroupRosterMemberInfo[] = [
      { partnerId: 'lead', role: 'lead', name: 'Lead' },
      { partnerId: 'coder', role: 'specialist', name: 'Coder' },
    ];

    assert.equal(formatGroupRoster({ members: [] }), null);
    assert.equal(formatGroupRoster({ members: oneMember }), null);
    assert.equal(formatGroupRoster({ conversationKind: 'group', members: oneMember }), null);
    assert.equal(formatGroupRoster({ conversationKind: 'dm', members: twoMembers }), null);
    assert.notEqual(formatGroupRoster({ members: twoMembers }), null);
  });

  it('formats member fields, clips descriptions <= 100 chars, and renders live job statuses', () => {
    const longDesc = `  Multi-line   description ${'x'.repeat(120)} tail  `;
    const members: GroupRosterMemberInfo[] = [
      {
        partnerId: 'lead-dev',
        role: 'lead',
        name: 'Lead Dev',
        description: longDesc,
        skills: ['planning', 'review'],
        mcpServers: ['mbot-runtime'],
        delegatesTo: ['lead-code', 'scout'],
      },
      {
        partnerId: 'coder',
        role: 'specialist',
        name: 'Coder',
        description: 'Implements backend modules',
        skills: ['typescript'],
        mcpServers: ['mbot-runtime', 'git'],
      },
      {
        partnerId: 'qa',
        role: 'specialist',
        name: 'QA',
        description: 'Runs verification',
      },
      {
        partnerId: 'researcher',
        role: 'specialist',
        name: 'Researcher',
        description: 'Reads codebase',
      },
    ];

    const jobs: DispatchJobRecord[] = [
      makeJob({
        id: 'job-write-1',
        targetPartnerId: 'coder',
        status: 'running',
        mode: 'write',
        writePaths: ['src/a.ts', 'src/b.ts'],
      }),
      makeJob({
        id: 'job-queued-1',
        targetPartnerId: 'coder',
        status: 'queued',
      }),
      makeJob({
        id: 'job-queued-2',
        targetPartnerId: 'coder',
        status: 'blocked_by_conflict',
      }),
      makeJob({
        id: 'job-wait-1',
        targetPartnerId: 'qa',
        status: 'waiting_lead_answer',
        mode: 'write',
        writePaths: ['tests/a.test.ts'],
      }),
      makeJob({
        id: 'job-ro-1',
        targetPartnerId: 'researcher',
        status: 'running',
        mode: 'read_only',
        writePaths: ['ignored.ts'],
      }),
      makeJob({
        id: 'job-done-1',
        targetPartnerId: 'lead-dev',
        status: 'completed',
      }),
    ];

    const formatted = formatGroupRoster({ conversationKind: 'group', members, jobs });
    assert.ok(formatted);
    assert.match(formatted.fingerprint, /^[a-f0-9]{64}$/);
    assert.ok(formatted.block.startsWith('<group_roster>\n'));
    assert.ok(formatted.block.endsWith('\n</group_roster>'));

    const lines = formatted.block.split('\n').slice(1, -1);
    assert.equal(lines.length, 4);

    const leadLine = lines[0]!;
    assert.match(leadLine, /^- lead-dev \(lead\) name="Lead Dev"/);
    const descMatch = leadLine.match(/desc="([^"]*)"/);
    assert.ok(descMatch);
    assert.ok(descMatch[1]!.length <= 100, `Expected clipped description <= 100 chars, got ${descMatch[1]!.length}`);
    assert.match(leadLine, /skills=\[planning,review\]/);
    assert.match(leadLine, /mcp=\[mbot-runtime\]/);
    assert.match(leadLine, /subagents=\[lead-code,scout\]/);
    assert.match(leadLine, /status=idle$/);

    const coderLine = lines[1]!;
    assert.match(coderLine, /status=running\(job-write-1, writePaths=\[src\/a\.ts,src\/b\.ts\]\) queued\(2\)$/);

    const qaLine = lines[2]!;
    assert.match(qaLine, /status=running\(job-wait-1, writePaths=\[tests\/a\.test\.ts\]\)$/);

    const researcherLine = lines[3]!;
    assert.match(researcherLine, /status=running\(job-ro-1\)$/);

    // Queued-only job case
    const queuedOnly = formatGroupRoster({
      conversationKind: 'group',
      members: members.slice(0, 2),
      jobs: [makeJob({ id: 'job-q', targetPartnerId: 'coder', status: 'queued' })],
    });
    assert.ok(queuedOnly);
    assert.match(queuedOnly.block, /coder .* status=queued\(1\)/);
  });

  it('gates injection via resolveGatedRosterBlock / selectRosterBlockForTurn', () => {
    const fingerprints = new Map<string, string>();
    const formattedA = formatGroupRoster({
      conversationKind: 'group',
      members: [
        { partnerId: 'lead', role: 'lead', name: 'Lead' },
        { partnerId: 'coder', role: 'specialist', name: 'Coder' },
      ],
    });
    assert.ok(formattedA);

    // First delta injects because no fingerprint recorded yet
    assert.equal(
      resolveGatedRosterBlock({
        fingerprints,
        conversationId: 'conv-1',
        partnerId: 'lead',
        mode: 'delta',
        formatted: formattedA,
      }),
      formattedA.block,
    );
    // Unchanged delta skips
    assert.equal(
      selectRosterBlockForTurn({
        fingerprints,
        conversationId: 'conv-1',
        partnerId: 'lead',
        mode: 'delta',
        formatted: formattedA,
      }),
      undefined,
    );
    // Snapshot always injects even when fingerprint matches
    assert.equal(
      resolveGatedRosterBlock({
        fingerprints,
        conversationId: 'conv-1',
        partnerId: 'lead',
        mode: 'snapshot',
        formatted: formattedA,
      }),
      formattedA.block,
    );
    // Changed fingerprint injects on delta
    const formattedB = formatGroupRoster({
      conversationKind: 'group',
      members: [
        { partnerId: 'lead', role: 'lead', name: 'Lead' },
        { partnerId: 'coder', role: 'specialist', name: 'Coder' },
      ],
      jobs: [makeJob({ id: 'j-1', targetPartnerId: 'coder', status: 'running', writePaths: ['a.ts'] })],
    });
    assert.ok(formattedB);
    assert.notEqual(formattedB.fingerprint, formattedA.fingerprint);
    assert.equal(
      resolveGatedRosterBlock({
        fingerprints,
        conversationId: 'conv-1',
        partnerId: 'lead',
        mode: 'delta',
        formatted: formattedB,
      }),
      formattedB.block,
    );
    // Null formatted clears cached key and returns undefined
    assert.equal(
      resolveGatedRosterBlock({
        fingerprints,
        conversationId: 'conv-1',
        partnerId: 'lead',
        mode: 'snapshot',
        formatted: null,
      }),
      undefined,
    );
    assert.equal(fingerprints.has('conv-1::lead'), false);
  });

  it('BlackboardCoordinator.assembleOutboundPrompt injects on snapshot, skips unchanged delta, re-injects on member/job changes, and skips DM', () => {
    const dir = makeTempDir();
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.db'));
    cleanups.push(() => sqlite.close());
    const blackboard = new GroupBlackboardStore(sqlite.db);
    const orchestration = new PartnerOrchestrationHub();
    const delegatesByPartner = new Map<string, string[]>([['lead', ['lead-code']]]);
    let activeJobs: DispatchJobRecord[] = [];

    sqlite.upsertPartner(makePartner('lead', {
      name: 'Group Lead',
      description: 'Coordinates group work',
      skills: ['planning'],
      mcpServers: ['mbot-runtime'],
    }));
    sqlite.upsertPartner(makePartner('coder', {
      name: 'Backend Coder',
      description: 'Writes TS modules',
      skills: ['tdd'],
      mcpServers: ['git'],
    }));
    sqlite.upsertPartner(makePartner('reviewer', {
      name: 'Reviewer',
      description: 'Audits diffs',
      skills: ['audit'],
      mcpServers: [],
    }));

    const now = new Date().toISOString();
    sqlite.createConversation({
      id: 'conv-group-1',
      kind: 'group',
      title: 'T77 Group',
      replyMode: 'lead',
      cwd: dir,
      keepAlive: false,
      members: [
        { conversationId: 'conv-group-1', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv-group-1', partnerId: 'coder', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });

    sqlite.createConversation({
      id: 'conv-dm-1',
      kind: 'dm',
      title: 'DM Lead',
      replyMode: 'lead',
      cwd: dir,
      keepAlive: false,
      members: [
        { conversationId: 'conv-dm-1', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });

    const coordinator = new BlackboardCoordinator({
      store: sqlite,
      blackboardStore: blackboard,
      orchestration,
      getPartnerDelegates: (id) => delegatesByPartner.get(id),
      getDispatchJobs: () => activeJobs,
      appendChatMessage: () => {
        throw new Error('unused');
      },
    });

    // 1. Snapshot turn injects <group_roster> with member capabilities and idle status
    const prompt1 = coordinator.assembleOutboundPrompt({
      conversationId: 'conv-group-1',
      partnerId: 'lead',
      userText: 'Kick off task',
      hasActiveEngineSession: false,
    });
    assert.match(prompt1, /<group_roster>/);
    assert.match(prompt1, /lead \(lead\) name="Group Lead".*subagents=\[lead-code\] status=idle/);
    assert.match(prompt1, /coder \(specialist\) name="Backend Coder".*skills=\[tdd\] mcp=\[git\].*status=idle/);

    // 2. Unchanged delta turn skips <group_roster>
    const prompt2 = coordinator.assembleOutboundPrompt({
      conversationId: 'conv-group-1',
      partnerId: 'lead',
      userText: 'Follow up',
      hasActiveEngineSession: true,
    });
    assert.doesNotMatch(prompt2, /<group_roster>/);

    // 3. Dispatch job status change triggers re-injection on delta turn
    activeJobs = [
      makeJob({
        id: 'job-99',
        conversationId: 'conv-group-1',
        targetPartnerId: 'coder',
        status: 'running',
        mode: 'write',
        writePaths: ['src/foo.ts'],
      }),
    ];
    const prompt3 = coordinator.assembleOutboundPrompt({
      conversationId: 'conv-group-1',
      partnerId: 'lead',
      userText: 'Check status',
      hasActiveEngineSession: true,
    });
    assert.match(prompt3, /<group_roster>/);
    assert.match(prompt3, /status=running\(job-99, writePaths=\[src\/foo\.ts\]\)/);

    // 4. Unchanged again -> skipped
    const prompt4 = coordinator.assembleOutboundPrompt({
      conversationId: 'conv-group-1',
      partnerId: 'lead',
      userText: 'Another follow up',
      hasActiveEngineSession: true,
    });
    assert.doesNotMatch(prompt4, /<group_roster>/);

    // 5. setDispatchJobsProvider & member list change triggers re-injection on delta turn
    coordinator.setDispatchJobsProvider(() => []);
    sqlite.db
      .prepare('INSERT INTO conversation_members (conversation_id, partner_id, harness, role, position, last_seen_seq) VALUES (?, ?, ?, ?, ?, ?)')
      .run('conv-group-1', 'reviewer', 'agy', 'specialist', 2, 0);

    const prompt5 = coordinator.assembleOutboundPrompt({
      conversationId: 'conv-group-1',
      partnerId: 'lead',
      userText: 'Reviewer joined',
      hasActiveEngineSession: true,
    });
    assert.match(prompt5, /<group_roster>/);
    assert.match(prompt5, /reviewer \(specialist\) name="Reviewer"/);
    assert.match(prompt5, /coder \(specialist\) .* status=idle/);

    // 6. Single-member DM conversation never injects <group_roster>
    const dmPrompt = coordinator.assembleOutboundPrompt({
      conversationId: 'conv-dm-1',
      partnerId: 'lead',
      userText: 'DM message',
      hasActiveEngineSession: false,
    });
    assert.doesNotMatch(dmPrompt, /<group_roster>/);
  });
});
