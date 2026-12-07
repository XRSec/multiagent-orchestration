/**
 * Purpose: Unit and guarded smoke tests for lock-free session scanners, trajectory parsers, partner resolver, and handoff builder.
 * Context: Verifies Antigravity Desktop/CLI deduplication, WAL snapshot reads, Claude JSONL parsing, and Cindy-style handoff budgets.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/imports-unit.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  buildDeterministicHandoffPrompt,
  hasExternalPresenceLock,
  parseImportSession,
  resolvePartnerFromAgent,
  scanImportCandidates,
  withReadOnlySqliteSnapshot,
  type HandoffHistoryTurn,
} from '../src/imports/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-imports-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSummaryDb(dbPath: string, rows: Array<Record<string, unknown>>, keepOpenWal = false): DatabaseSync | undefined {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      app_data_dir TEXT
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, step_count, last_modified_time, workspace_uris,
      agent_name, parent_conversation_id, nesting_depth, app_data_dir
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    insert.run(
      String(r.conversation_id),
      String(r.title ?? ''),
      Number(r.step_count ?? 0),
      String(r.last_modified_time ?? ''),
      String(r.workspace_uris ?? '[]'),
      String(r.agent_name ?? ''),
      String(r.parent_conversation_id ?? ''),
      Number(r.nesting_depth ?? 0),
      String(r.app_data_dir ?? ''),
    );
  }
  if (keepOpenWal) return db;
  db.close();
  return undefined;
}

function writeTranscript(rootDir: string, id: string, steps: unknown[], fileName = 'transcript_full.jsonl'): void {
  const logsDir = path.join(rootDir, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, fileName), steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Lock-free SQLite WAL snapshot & presence lock check', () => {
  it('reads uncommitted/WAL-active summary DB via FICLONE snapshot and never opens .lock files', () => {
    const root = makeTempDir();
    const dbPath = path.join(root, 'conversation_summaries.db');
    const openDb = createSummaryDb(
      dbPath,
      [{ conversation_id: 'sess-wal', title: 'WAL Active', step_count: 5, app_data_dir: 'antigravity' }],
      true,
    )!;
    try {
      const count = withReadOnlySqliteSnapshot(dbPath, (snap) => {
        const row = snap.prepare('SELECT COUNT(*) as cnt FROM conversation_summaries').get() as { cnt: number };
        return row.cnt;
      });
      assert.equal(count, 1);
    } finally {
      openDb.close();
    }

    const presenceDir = path.join(root, 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    const lockFile = path.join(presenceDir, 'sess-wal.lock');
    fs.writeFileSync(lockFile, '12345', { mode: 0o000 });
    assert.equal(hasExternalPresenceLock(root, 'sess-wal'), true);
    assert.equal(hasExternalPresenceLock(root, 'sess-missing'), false);
  });
});

describe('Antigravity multi-source scanning, deduplication & micro-trajectory parsing', () => {
  it('deduplicates desktop vs CLI mirrors, skips internal subagents, and parses polymorphic tools & latest model', () => {
    const base = makeTempDir();
    const desktopDir = path.join(base, 'antigravity');
    const cliDir = path.join(base, 'antigravity-cli');
    const agentsDir = path.join(base, 'agents');
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'lead-orchestrator.md'),
      `---\nname: lead-orchestrator\ndescription: "DAG lead"\ntools:\n  - define_subagent\n  - invoke_subagent\nskills:\n  - deep-research\n---\n\n# Lead Soul\nCoordinate subagents.\n`,
      'utf8',
    );

    const workspaceUri = JSON.stringify([`file://${path.join(base, 'repo')}`]);
    createSummaryDb(path.join(desktopDir, 'conversation_summaries.db'), [
      {
        conversation_id: 'sess-1',
        title: 'Desktop Orchestrator',
        step_count: 42,
        last_modified_time: '2026-12-02 12:00:00+00:00',
        workspace_uris: workspaceUri,
        agent_name: 'lead-orchestrator',
        parent_conversation_id: '',
        nesting_depth: 0,
        app_data_dir: 'antigravity',
      },
      {
        conversation_id: 'sub-internal',
        title: 'Internal Subagent',
        step_count: 8,
        last_modified_time: '2026-12-02 12:01:00+00:00',
        workspace_uris: workspaceUri,
        agent_name: '',
        parent_conversation_id: 'sess-1',
        nesting_depth: 1,
        app_data_dir: 'antigravity',
      },
    ]);
    createSummaryDb(path.join(cliDir, 'conversation_summaries.db'), [
      {
        conversation_id: 'sess-1',
        title: 'Desktop Orchestrator (Stale Mirror)',
        step_count: 10,
        last_modified_time: '2026-12-02 11:00:00+00:00',
        workspace_uris: workspaceUri,
        agent_name: 'lead-orchestrator',
        parent_conversation_id: '',
        nesting_depth: 0,
        app_data_dir: 'antigravity',
      },
    ]);

    const subagentsMetaDir = path.join(desktopDir, 'brain', 'sess-1', '.system_generated', 'subagents');
    fs.mkdirSync(subagentsMetaDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentsMetaDir, 'child-1.json'),
      JSON.stringify({ conversationId: 'child-uuid-1', subagentDescriptor: { typeName: 'lo-scout', role: 'Scout' } }),
    );

    const steps = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-02T11:50:00Z',
        content: '<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>\n<USER_REQUEST>\nBuild import engine\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOS: mac\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T11:50:01Z',
        model: 'gemini-4-flash',
        thinking: 'First plan steps.',
        tool_calls: [
          { name: 'update_steps', args: JSON.stringify({ steps: [{ title: 'Plan' }] }) },
          { name: 'define_subagent', args: { typeName: 'lo-scout', systemPrompt: 'Scout' } },
          { name: 'invoke_subagent', args: JSON.stringify({ typeName: 'lo-scout', role: 'Scout repo' }) },
          { name: 'swarm', args: { task: 'parallel' } },
          { name: 'call_mcp_tool', args: { server_name: 'nmem', tool_name: 'search', arguments: { q: 'mbot' } } },
        ],
      },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', created_at: '2026-12-02T11:50:02Z', content: 'Created At: 2026-12-02T11:50:01Z\nCompleted At: 2026-12-02T11:50:02Z\nSteps updated' },
      { step_index: 3, type: 'GENERIC', source: 'MODEL', created_at: '2026-12-02T11:50:03Z', content: 'Defined lo-scout' },
      { step_index: 4, type: 'GENERIC', source: 'MODEL', created_at: '2026-12-02T11:50:04Z', content: 'Created the following subagent:\n{"conversationId": "child-uuid-1"}' },
      { step_index: 5, type: 'ERROR_MESSAGE', created_at: '2026-12-02T11:50:05Z', error: 'Swarm disabled' },
      { step_index: 6, type: 'GENERIC', source: 'MODEL', created_at: '2026-12-02T11:50:06Z', content: 'MCP result ok' },
      { step_index: 7, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T11:50:07Z', model: 'gemini-4-flash', thinking: 'Wait for scout.', content: 'Dispatched scout.' },
      { step_index: 8, type: 'SYSTEM_MESSAGE', created_at: '2026-12-02T11:50:08Z', content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T11:50:08Z sender=child-uuid-1 priority=HIGH content=Found 3 files\n</SYSTEM_MESSAGE>' },
      { step_index: 9, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T11:50:10Z', model: 'gemini-pro-orchestrator', thinking: 'Synthesizing.', content: 'All done.' },
    ];
    writeTranscript(desktopDir, 'sess-1', steps);
    writeTranscript(cliDir, 'sess-1', [steps[0]]);
    // Mark the stale CLI mirror transcript as older than the desktop transcript.
    const staleDate = new Date('2026-12-02T11:00:00Z');
    fs.utimesSync(path.join(cliDir, 'brain', 'sess-1', '.system_generated', 'logs', 'transcript_full.jsonl'), staleDate, staleDate);
    writeTranscript(desktopDir, 'sub-internal', [steps[0]]);

    const roots = {
      antigravityDesktopDir: desktopDir,
      antigravityCliDir: cliDir,
      claudeProjectsDir: claudeDir,
      geminiAgentsDir: agentsDir,
    };
    const importedMap = new Map([['sess-1', 'conv_existing']]);
    const candidates = scanImportCandidates({ roots, importedExternalIds: importedMap });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].source, 'antigravity');
    assert.equal(candidates[0].stepCount, 42);
    assert.equal(candidates[0].detectedAgent, 'lead-orchestrator');
    assert.equal(candidates[0].model, 'gemini-pro-orchestrator');
    assert.equal(candidates[0].alreadyImported, true);
    assert.equal(candidates[0].importedConversationId, 'conv_existing');

    const parsed = parseImportSession({ source: 'antigravity', externalId: 'sess-1', roots });
    assert.equal(parsed.bundle.useDefaultAgent, false);
    assert.equal(parsed.bundle.resolvedPartnerId, 'lead-orchestrator');
    assert.equal(parsed.partnerSeed.hasGlobalAgentFile, true);
    assert.match(parsed.partnerSeed.soulMarkdown, /Coordinate subagents/);
    assert.deepEqual(parsed.partnerSeed.tools, ['define_subagent', 'invoke_subagent']);
    assert.equal(parsed.bundle.messages.length, 3);
    assert.equal(parsed.bundle.messages[0].content, 'Build import engine');

    const turn1 = parsed.bundle.messages[1];
    assert.equal(turn1.senderKind, 'partner');
    assert.equal(turn1.meta?.trajectory?.toolCalls.length, 5);
    assert.equal(turn1.meta?.trajectory?.toolCalls[0].toolName, 'update_steps');
    assert.equal(turn1.meta?.trajectory?.toolCalls[2].status, 'completed');
    assert.match(String(turn1.meta?.trajectory?.toolCalls[2].output), /Subagent Handoff · lo-scout/);
    assert.equal(turn1.meta?.trajectory?.toolCalls[3].status, 'failed');
    assert.equal(turn1.meta?.trajectory?.toolCalls[4].kind, 'mcp');
    assert.equal(turn1.meta?.trajectory?.toolCalls[4].canonicalName, 'mcp:nmem:search');
    assert.match(turn1.meta?.trajectory?.thinking ?? '', /First plan steps/);

    const defaultSeed = resolvePartnerFromAgent({ detectedAgent: null, model: 'gemini-4-carbon-medium', harness: 'agy', roots });
    assert.equal(defaultSeed.partnerId, 'default');
    assert.equal(defaultSeed.useDefaultAgent, true);
  });

  it('keeps pre-exit_plan_mode launch model while preserving per-turn step models in trajectory metadata', () => {
    const base = makeTempDir();
    const desktopDir = path.join(base, 'antigravity');
    const cliDir = path.join(base, 'antigravity-cli');
    const claudeDir = path.join(base, 'claude');
    const agentsDir = path.join(base, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    createSummaryDb(path.join(desktopDir, 'conversation_summaries.db'), [
      {
        conversation_id: 'plan-sess',
        title: 'Plan Handoff Session',
        step_count: 6,
        last_modified_time: '2026-12-02 12:10:00+00:00',
        workspace_uris: JSON.stringify([`file://${base}`]),
        agent_name: '',
        parent_conversation_id: '',
        nesting_depth: 0,
        app_data_dir: 'antigravity',
      },
    ]);
    writeTranscript(desktopDir, 'plan-sess', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T12:00:00Z', content: '<USER_REQUEST>\nPlan & execute\n</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T12:00:01Z',
        model: 'gemini-4-carbon-medium',
        thinking: 'Planning on carbon.',
        tool_calls: [{ name: 'exit_plan_mode', args: {} }],
        content: 'Plan approved.',
      },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', created_at: '2026-12-02T12:00:02Z', content: 'Exited plan mode' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', created_at: '2026-12-02T12:00:02Z', content: 'Plan execution started' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T12:00:03Z',
        model: 'gemini-4-hydrogen-high',
        thinking: 'Executing on hydrogen.',
        content: 'Implemented.',
      },
    ]);

    const roots = {
      antigravityDesktopDir: desktopDir,
      antigravityCliDir: cliDir,
      claudeProjectsDir: claudeDir,
      geminiAgentsDir: agentsDir,
    };
    const candidates = scanImportCandidates({ roots });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].detectedAgent, null);
    assert.equal(candidates[0].model, 'gemini-4-carbon-medium');

    const parsed = parseImportSession({ source: 'antigravity', externalId: 'plan-sess', roots });
    assert.equal(parsed.bundle.candidate.model, 'gemini-4-carbon-medium');
    assert.equal(parsed.bundle.useDefaultAgent, true);
    assert.equal(parsed.bundle.resolvedPartnerId, 'default');
    assert.equal(parsed.bundle.messages[1].meta?.trajectory?.model, 'gemini-4-carbon-medium');
    assert.equal(parsed.bundle.messages[2].meta?.trajectory?.model, 'gemini-4-hydrogen-high');
  });
});

describe('Claude Code scanner/parser & deterministic handoff builder', () => {
  it('scans Claude JSONL skipping sidechains/subagents and parses tool_use/tool_result pairs', () => {
    const base = makeTempDir();
    const claudeDir = path.join(base, 'claude');
    const projDir = path.join(claudeDir, '-tmp-proj');
    const subDir = path.join(claudeDir, 'subagents');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'ignored.jsonl'), JSON.stringify({ type: 'user', message: { content: 'sub' } }) + '\n');

    const lines = [
      { type: 'ai-title', aiTitle: 'Auto Title' },
      { type: 'custom-title', customTitle: 'Preferred Custom Title' },
      { type: 'user', isMeta: true, timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'System meta prompt' } },
      { type: 'user', cwd: '/tmp/work', timestamp: '2026-12-01T10:00:01Z', message: { role: 'user', content: 'Inspect package.json' } },
      { type: 'assistant', isSidechain: true, timestamp: '2026-12-01T10:00:02Z', message: { role: 'assistant', model: 'wrong-sidechain', content: [{ type: 'text', text: 'Sidechain' }] } },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:03Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'thinking', thinking: 'Checking package.json' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/index.ts' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:04Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const ok = true;' }] },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:05Z',
        message: { role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Done inspecting.' }] },
      },
    ];
    fs.writeFileSync(path.join(projDir, 'claude-sess-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const roots = {
      antigravityDesktopDir: path.join(base, 'none-agy'),
      antigravityCliDir: path.join(base, 'none-cli'),
      claudeProjectsDir: claudeDir,
      geminiAgentsDir: path.join(base, 'none-agents'),
    };
    const scanned = scanImportCandidates({ roots });
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0].source, 'claude');
    assert.equal(scanned[0].title, 'Preferred Custom Title');
    assert.equal(scanned[0].model, 'claude-sonnet-4-5');
    assert.equal(scanned[0].cwd, '/tmp/work');

    const parsed = parseImportSession({ source: 'claude', externalId: 'claude-sess-1', roots });
    const parsedLegacy = parseImportSession({ source: 'claude-code', externalId: 'claude-sess-1', roots });
    assert.equal(parsedLegacy.bundle.candidate.source, 'claude');
    assert.equal(parsed.bundle.useDefaultAgent, true);
    assert.equal(parsed.bundle.resolvedPartnerId, 'default');
    assert.equal(parsed.bundle.messages.length, 2);
    assert.equal(parsed.bundle.messages[1].meta?.trajectory?.toolCalls[0].status, 'completed');
    assert.equal(parsed.bundle.messages[1].meta?.trajectory?.toolCalls[0].output, 'export const ok = true;');
  });

  it('builds deterministic Cindy-style handoff prompt preserving ledger, early user prompts, and recent tail', () => {
    const history: HandoffHistoryTurn[] = [];
    for (let i = 0; i < 16; i += 1) {
      history.push({
        senderKind: 'user',
        senderId: 'user',
        content: `User goal #${i}: ` + 'x'.repeat(350),
      });
      history.push({
        senderKind: 'partner',
        senderId: 'lead-orchestrator',
        content: `Partner conclusion #${i}: ` + 'y'.repeat(350),
        meta: {
          trajectory: {
            toolCalls: [
              {
                toolCallId: `tc_${i}`,
                canonicalName: i % 2 === 0 ? 'read_file' : 'run_command',
                kind: 'native',
                toolName: i % 2 === 0 ? 'read_file' : 'run_command',
                arguments: i % 2 === 0 ? { Path: `src/mod_${i}.ts` } : { CommandLine: `npm test -- ${i}` },
                status: 'completed',
              },
            ],
          },
        },
      });
    }
    const prompt = buildDeterministicHandoffPrompt({
      cwd: '/workspace/mbot',
      newUserMessage: 'Continue implementing Wave 2',
      history,
      sourceEngineLabel: 'Antigravity Desktop',
      targetEngineLabel: 'Daemon Runtime',
      maxChars: 5_000,
    });
    assert.match(prompt, /\[Session handoff · internal context\]/);
    assert.match(prompt, /== Work ledger \(auto-extracted\) ==/);
    assert.match(prompt, /src\/mod_14\.ts/);
    assert.match(prompt, /cmd: npm test -- 15/);
    assert.match(prompt, /== Conversation replay ==/);
    assert.match(prompt, /Early user requests/);
    assert.match(prompt, /records omitted here/);
    assert.match(prompt, /User goal #0/);
    assert.match(prompt, /Partner conclusion #15/);
    assert.match(prompt, /== End of handoff note; the user's new message follows ==\n\nContinue implementing Wave 2/);
  });
});

describe('Guarded local live-session smoke verification', () => {
  it('parses local lead-orchestrator and default-agy sessions accurately when present', () => {
    const home = os.homedir();
    const agyDir = path.join(home, '.gemini', 'antigravity');
    const leadId = 'b72a43f6-7f51-4008-967d-bd0cf8f58622';
    const defId = '7514d656-e1ee-4b5f-9f4f-d09b5ccd0e81';
    if (
      !fs.existsSync(path.join(agyDir, 'conversation_summaries.db')) ||
      !fs.existsSync(path.join(agyDir, 'brain', leadId, '.system_generated', 'logs', 'transcript_full.jsonl')) ||
      !fs.existsSync(path.join(agyDir, 'brain', defId, '.system_generated', 'logs', 'transcript_full.jsonl'))
    ) {
      return;
    }

    const lead = parseImportSession({ source: 'antigravity', externalId: leadId });
    assert.equal(lead.bundle.candidate.detectedAgent, 'lead-orchestrator');
    assert.equal(lead.bundle.candidate.model, 'gemini-pro-orchestrator');
    assert.equal(lead.bundle.useDefaultAgent, false);
    assert.equal(lead.bundle.resolvedPartnerId, 'lead-orchestrator');
    assert.ok(lead.bundle.totalToolCallCount >= 100, `Expected >=100 tool calls, got ${lead.bundle.totalToolCallCount}`);

    const def = parseImportSession({ source: 'antigravity', externalId: defId });
    assert.equal(def.bundle.candidate.detectedAgent, null);
    assert.equal(def.bundle.candidate.model, 'gemini-4-carbon-medium');
    assert.equal(def.bundle.useDefaultAgent, true);
    assert.equal(def.bundle.resolvedPartnerId, 'default');
    assert.ok(def.bundle.totalToolCallCount >= 100, `Expected >=100 tool calls, got ${def.bundle.totalToolCallCount}`);
  });
});
