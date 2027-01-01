/**
 * Purpose: End-to-end HTTP tests for /api/imports/{scan,execute} and native-resume vs deterministic handoff continuation.
 * Context: Verifies unlocked Antigravity --app-data-dir resume (-32000 retry) and locked custom-agent fallback handoff.
 * Exports/Usage: Executed via `node --test tests/session-import-e2e.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  AcpRpcError,
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  type AcpSpawnSpec,
  type AcpTransport,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type HarnessAdapter,
} from '@multiagent/agent-bridge';
import {
  createMbotDaemon,
  type ChatMessageRecord,
  type ExecuteImportResult,
  type ImportCandidateSummary,
} from '../src/index.ts';

interface RecordedSpawn {
  args: string[];
  prompts: string[];
  resumedSessionIds: string[];
}

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const task = cleanupQueue.pop();
    if (task) await task();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createSummaryDb(dbPath: string, rows: Array<Record<string, unknown>>): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, app_data_dir TEXT);`);
  const insert = db.prepare(`INSERT INTO conversation_summaries (conversation_id, title, step_count, last_modified_time, workspace_uris, agent_name, parent_conversation_id, nesting_depth, app_data_dir) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of rows) {
    insert.run(
      String(r.conversation_id), String(r.title ?? ''), Number(r.step_count ?? 0),
      String(r.last_modified_time ?? ''), String(r.workspace_uris ?? '[]'),
      String(r.agent_name ?? ''), String(r.parent_conversation_id ?? ''),
      Number(r.nesting_depth ?? 0), String(r.app_data_dir ?? ''),
    );
  }
  db.close();
}

function writeTranscript(rootDir: string, id: string, steps: unknown[]): void {
  const logsDir = path.join(rootDir, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
}

function createMockAgyAdapter(options: { failResumeForIds?: Set<string> }) {
  const spawns: RecordedSpawn[] = [];
  const resumeAttempts = new Map<string, number>();

  const adapter = new AgyHarnessAdapter({
    authRetryDelaysMs: [1, 1],
    transportFactory: async (spec: AcpSpawnSpec): Promise<AcpTransport> => {
      const rec: RecordedSpawn = { args: spec.args, prompts: [], resumedSessionIds: [] };
      spawns.push(rec);
      let notifHandler: ((method: string, params: unknown) => void) | undefined;
      let currentExtId = 'fresh-ext-1';

      return {
        async request<T>(method: string, params?: unknown): Promise<T> {
          const payload = (params ?? {}) as Record<string, unknown>;
          if (method === 'initialize') return { protocolVersion: 1 } as T;
          if (method === 'session/new') {
            currentExtId = `fresh-ext-${spawns.length}`;
            return { sessionId: currentExtId } as T;
          }
          if (method === 'session/resume') {
            const sid = String(payload.sessionId ?? '');
            rec.resumedSessionIds.push(sid);
            const attempt = (resumeAttempts.get(sid) ?? 0) + 1;
            resumeAttempts.set(sid, attempt);
            if (options.failResumeForIds?.has(sid)) {
              throw new AcpRpcError(-32001, 'Session not found in target app-data-dir');
            }
            if (attempt === 1) {
              throw new AcpRpcError(-32000, 'Authentication required');
            }
            currentExtId = sid;
            return { sessionId: sid } as T;
          }
          if (method === 'session/load') {
            throw new AcpRpcError(-32001, 'Session load unavailable');
          }
          if (method === 'session/set_model') return {} as T;
          if (method === 'session/prompt') {
            const blocks = (payload.prompt ?? []) as Array<{ text?: string }>;
            const text = blocks.map((b) => b.text ?? '').join('');
            rec.prompts.push(text);
            notifHandler?.('session/update', {
              sessionId: currentExtId,
              update: { sessionUpdate: 'agent_message_chunk', content: { text: `ACK:${rec.prompts.length}` } },
            });
            return { stopReason: 'end_turn' } as T;
          }
          return {} as T;
        },
        async notify() {},
        onNotification(handler) {
          notifHandler = handler;
          return () => { notifHandler = undefined; };
        },
        onServerRequest() {},
        async close() {},
      };
    },
  });

  return { adapter, spawns, resumeAttempts };
}

function createImportEnv(prefix: string) {
  const base = makeTempDir(prefix);
  const workspaceRoot = path.join(base, 'workspace');
  const stateDir = path.join(workspaceRoot, '.mbot');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const desktopDir = path.join(base, 'antigravity');
  const cliDir = path.join(base, 'antigravity-cli');
  const claudeDir = path.join(base, 'claude-projects');
  const agentsDir = path.join(base, 'gemini-agents');
  for (const d of [workspaceRoot, partnersRootDir, desktopDir, cliDir, claudeDir, agentsDir]) fs.mkdirSync(d, { recursive: true });
  return { base, workspaceRoot, stateDir, partnersRootDir, desktopDir, cliDir, claudeDir, agentsDir };
}

async function startImportDaemon(env: ReturnType<typeof createImportEnv>, adapters: Partial<Record<'agy' | 'claude-code', HarnessAdapter>>) {
  const daemon = createMbotDaemon({
    host: '127.0.0.1', port: 0, dbPath: path.join(env.stateDir, 'daemon.sqlite'),
    stateDir: env.stateDir, workspaceRoot: env.workspaceRoot, partnersRootDir: env.partnersRootDir, adapters,
    importSourceRoots: { antigravityDesktopDir: env.desktopDir, antigravityCliDir: env.cliDir, claudeProjectsDir: env.claudeDir, geminiAgentsDir: env.agentsDir },
    autoStartScheduler: false, sseKeepaliveMs: 0,
    brokerMode: 'in-process',
  });
  cleanupQueue.push(async () => daemon.stop({ shutdownSessions: true, killSessions: true }).catch(() => {}));
  const addr = await daemon.start();
  return { daemon, baseUrl: addr.baseUrl };
}

function createMockClaudeForkRig(opts: { forkedIds: string[]; failOnTurn?: Set<number>; onBeforeInit?: () => void }) {
  const spawns: Array<{ args: string[]; prompts: string[] }> = [];
  const adapter = new ClaudeCodeHarnessAdapter({
    transportFactory: async (spec: ClaudeSpawnSpec): Promise<ClaudeStreamTransport> => {
      const rec = { args: spec.args, prompts: [] as string[] };
      spawns.push(rec);
      const idx = spawns.length - 1;
      const frameHandlers = new Set<(f: Record<string, unknown>) => void>();
      const emit = (f: Record<string, unknown>) => { for (const h of [...frameHandlers]) h(f); };
      return {
        async send(frame) {
          if (frame.type !== 'user') return;
          rec.prompts.push(String((frame.message as { content?: unknown })?.content ?? ''));
          opts.onBeforeInit?.();
          emit({ type: 'system', subtype: 'init', session_id: opts.forkedIds[idx] ?? `cc-forked-${idx + 1}` });
          if (opts.failOnTurn?.has(idx)) {
            emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Forked turn error' });
            return;
          }
          emit({ type: 'assistant', message: { content: [{ type: 'text', text: `CC_ACK:${rec.prompts.length}` }] } });
          emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
        },
        onFrame(h) { frameHandlers.add(h); return () => frameHandlers.delete(h); },
        onClose() { return () => {}; },
        async close() {},
      };
    },
  });
  return { adapter, spawns };
}

async function waitForPartnerReply(baseUrl: string, conversationId: string, expectedMinCount: number): Promise<ChatMessageRecord[]> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/conversations/${conversationId}/messages`);
    const json = (await res.json()) as { ok: true; data: ChatMessageRecord[] };
    const partnerCount = json.data.filter((m) => m.senderKind === 'partner').length;
    if (partnerCount >= expectedMinCount) return json.data;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${expectedMinCount} partner messages in ${conversationId}`);
}

describe('HTTP /api/imports/{scan,execute} & deterministic handoff continuation E2E', () => {
  it('executes imports with trajectories, resumes unlocked sessions with -32000 retry, and falls back to handoff when locked or cross-domain', async () => {
    const env = createImportEnv('mbot-import-e2e-');
    const { workspaceRoot, stateDir, desktopDir, agentsDir } = env;

    fs.writeFileSync(
      path.join(agentsDir, 'lead-orchestrator.md'),
      `---\nname: lead-orchestrator\ndescription: "DAG orchestrator"\ntools:\n  - define_subagent\n  - invoke_subagent\nskills:\n  - deep-research\n---\n\n# Lead Soul\nCoordinate specialist workers.\n`,
      'utf8',
    );

    const wsUri = JSON.stringify([`file://${workspaceRoot}`]);
    createSummaryDb(path.join(desktopDir, 'conversation_summaries.db'), [
      { conversation_id: 'sess-default-unlocked', title: 'Default Unlocked Chat', step_count: 4, last_modified_time: '2026-12-02 12:00:00+00:00', workspace_uris: wsUri, agent_name: '', parent_conversation_id: '', nesting_depth: 0, app_data_dir: 'antigravity' },
      { conversation_id: 'sess-lead-locked', title: 'Locked Lead Session', step_count: 6, last_modified_time: '2026-12-02 12:05:00+00:00', workspace_uris: wsUri, agent_name: 'lead-orchestrator', parent_conversation_id: '', nesting_depth: 0, app_data_dir: 'antigravity' },
      { conversation_id: 'sess-domain-fail', title: 'Domain Mismatch Fallback', step_count: 4, last_modified_time: '2026-12-02 11:55:00+00:00', workspace_uris: wsUri, agent_name: '', parent_conversation_id: '', nesting_depth: 0, app_data_dir: 'antigravity' },
    ]);

    const buildSampleSteps = (model: string, prompt: string, reply: string) => [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T11:50:00Z', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T11:50:01Z', model,
        thinking: 'Checking workspace files.',
        tool_calls: [{ name: 'read_file', args: { Path: 'src/index.ts' } }],
        content: reply,
      },
    ];
    writeTranscript(desktopDir, 'sess-default-unlocked', buildSampleSteps('gemini-4-carbon-medium', 'Inspect default', 'Checked default.'));
    writeTranscript(desktopDir, 'sess-lead-locked', buildSampleSteps('gemini-pro-orchestrator', 'Plan DAG', 'DAG planned.'));
    writeTranscript(desktopDir, 'sess-domain-fail', buildSampleSteps('gemini-4-carbon-medium', 'Old domain task', 'Done old domain.'));

    // Place an unreadable 0o000 presence lock on sess-lead-locked to prove zero .lock open attempts.
    const presenceDir = path.join(desktopDir, 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    fs.writeFileSync(path.join(presenceDir, 'sess-lead-locked.lock'), '99999', { mode: 0o000 });

    const rig = createMockAgyAdapter({ failResumeForIds: new Set(['sess-domain-fail']) });
    const { daemon, ...addr } = await startImportDaemon(env, { agy: rig.adapter, 'claude-code': rig.adapter });

    // 1. Scan candidates via HTTP
    const scan1Res = await fetch(`${addr.baseUrl}/api/imports/scan`);
    assert.equal(scan1Res.status, 200);
    const scan1 = (await scan1Res.json()) as { ok: true; data: ImportCandidateSummary[] };
    assert.equal(scan1.data.length, 3);
    assert.equal(scan1.data.every((c) => c.alreadyImported === false), true);

    // 2. Import unlocked default-agy session and verify native --app-data-dir session/resume + -32000 retry
    const impDefRes = await fetch(`${addr.baseUrl}/api/imports/execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'antigravity', externalId: 'sess-default-unlocked' }),
    });
    assert.equal(impDefRes.status, 200);
    const impDef = ((await impDefRes.json()) as { ok: true; data: ExecuteImportResult }).data;
    assert.equal(impDef.partnerId, 'default');
    assert.equal(impDef.useDefaultAgent, true);
    assert.equal(impDef.model, 'gemini-4-carbon-medium');
    assert.equal(impDef.pendingImportHandoff, true);
    assert.equal(impDef.importedMessageCount, 2);
    assert.equal(impDef.importedToolCallCount, 1);

    // Idempotent re-execute without forceReimport returns same conversation
    const impDefAgain = ((await (await fetch(`${addr.baseUrl}/api/imports/execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'antigravity', externalId: 'sess-default-unlocked' }),
    })).json()) as { ok: true; data: ExecuteImportResult }).data;
    assert.equal(impDefAgain.conversation.id, impDef.conversation.id);

    await fetch(`${addr.baseUrl}/api/conversations/${impDef.conversation.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Continue unlocked session' }),
    });
    await waitForPartnerReply(addr.baseUrl, impDef.conversation.id, 2);

    assert.equal(rig.resumeAttempts.get('sess-default-unlocked'), 2);
    const defSpawn = rig.spawns[0];
    assert.equal(defSpawn.args.includes('--agent'), false);
    assert.equal(defSpawn.args[defSpawn.args.indexOf('--model') + 1], 'gemini-4-carbon-medium');
    assert.equal(defSpawn.args[defSpawn.args.indexOf('--app-data-dir') + 1], 'antigravity');
    assert.ok(defSpawn.prompts[0]?.startsWith('Continue unlocked session'));
    assert.equal(
      daemon.service.sessionPool.importStore.getSessionImportByConversationId(impDef.conversation.id)?.pendingImportHandoff,
      false,
    );

    // 3. Import locked lead-orchestrator session -> skip resume, materialize partner without touching cwd .agents/agents.json, fallback to deterministic handoff
    const impLeadRes = await fetch(`${addr.baseUrl}/api/imports/execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'antigravity', externalId: 'sess-lead-locked' }),
    });
    assert.equal(impLeadRes.status, 200);
    const impLead = ((await impLeadRes.json()) as { ok: true; data: ExecuteImportResult }).data;
    assert.equal(impLead.partnerId, 'lead-orchestrator');
    assert.equal(impLead.useDefaultAgent, false);
    assert.equal(impLead.detectedAgent, 'lead-orchestrator');
    assert.equal(impLead.model, 'gemini-pro-orchestrator');
    assert.equal(impLead.pendingImportHandoff, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'partners', 'lead-orchestrator', 'manifest.json')), true);
    const workspaceAgentsPath = path.join(workspaceRoot, '.agents', 'agents.json');
    if (fs.existsSync(workspaceAgentsPath)) {
      const agentsJson = JSON.parse(fs.readFileSync(workspaceAgentsPath, 'utf8')) as { entries?: Array<{ path?: string }> };
      assert.equal((agentsJson.entries ?? []).some((e) => e.path?.includes('lead-orchestrator')), false);
    }

    await fetch(`${addr.baseUrl}/api/conversations/${impLead.conversation.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Implement phase 4b' }),
    });
    const leadMsgs1 = await waitForPartnerReply(addr.baseUrl, impLead.conversation.id, 2);
    const storedUser1 = leadMsgs1.find((m) => m.senderKind === 'user' && m.content === 'Implement phase 4b');
    assert.ok(storedUser1);

    assert.equal(rig.resumeAttempts.has('sess-lead-locked'), false);
    const leadSpawn = rig.spawns[1];
    assert.equal(leadSpawn.args[leadSpawn.args.indexOf('--model') + 1], 'gemini-pro-orchestrator');
    assert.equal(leadSpawn.args[leadSpawn.args.indexOf('--agent') + 1], 'lead-orchestrator');
    assert.equal(leadSpawn.args[leadSpawn.args.indexOf('--app-data-dir') + 1], 'antigravity-cli');
    assert.equal(leadSpawn.args[leadSpawn.args.indexOf('--gemini-dir') + 1], path.join(stateDir, 'engines', 'antigravity', 'api-home', '.gemini'));
    assert.match(leadSpawn.prompts[0], /\[Session handoff · internal context\]/);
    assert.match(leadSpawn.prompts[0], /src\/index\.ts/);
    assert.match(leadSpawn.prompts[0], /Implement phase 4b/);

    // Turn 2 on lead-orchestrator runs directly without handoff block on the same session
    await fetch(`${addr.baseUrl}/api/conversations/${impLead.conversation.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Run tests next' }),
    });
    await waitForPartnerReply(addr.baseUrl, impLead.conversation.id, 3);
    assert.equal(rig.spawns.length, 2);
    assert.ok(leadSpawn.prompts[1]?.startsWith('Run tests next'));

    // 4. Unlocked session whose resume fails -> auto-fallback to fresh default-agy + deterministic handoff
    const impFail = ((await (await fetch(`${addr.baseUrl}/api/imports/execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'antigravity', externalId: 'sess-domain-fail' }),
    })).json()) as { ok: true; data: ExecuteImportResult }).data;
    await fetch(`${addr.baseUrl}/api/conversations/${impFail.conversation.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Continue after domain fallback' }),
    });
    await waitForPartnerReply(addr.baseUrl, impFail.conversation.id, 2);
    const fallbackSpawn = rig.spawns[rig.spawns.length - 1];
    assert.equal(fallbackSpawn.args.includes('--agent'), false);
    assert.equal(fallbackSpawn.args[fallbackSpawn.args.indexOf('--model') + 1], 'gemini-4-carbon-medium');
    assert.match(fallbackSpawn.prompts[0], /\[Session handoff · internal context\]/);
    assert.match(fallbackSpawn.prompts[0], /Continue after domain fallback/);

    // 5. Verify scan shows imported status and forceReimport creates fresh conversation
    const scan2 = ((await (await fetch(`${addr.baseUrl}/api/imports/scan`)).json()) as { ok: true; data: ImportCandidateSummary[] }).data;
    assert.equal(scan2.every((c) => c.alreadyImported === true), true);

    const reimported = ((await (await fetch(`${addr.baseUrl}/api/imports/execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'antigravity', externalId: 'sess-default-unlocked', forceReimport: true }),
    })).json()) as { ok: true; data: ExecuteImportResult }).data;
    assert.notEqual(reimported.conversation.id, impDef.conversation.id);
    assert.equal(reimported.pendingImportHandoff, true);
  });

  it('syncs /api/imports/scan and allows clean re-import after soft-trash and empty-trash', async () => {
    const env = createImportEnv('mbot-import-trash-');
    createSummaryDb(path.join(env.desktopDir, 'conversation_summaries.db'), [
      {
        conversation_id: 'sess-trash-sync', title: 'Trash Sync Session', step_count: 2,
        last_modified_time: '2026-12-02 12:00:00+00:00', workspace_uris: JSON.stringify([`file://${env.workspaceRoot}`]),
        agent_name: '', parent_conversation_id: '', nesting_depth: 0, app_data_dir: 'antigravity',
      },
    ]);
    writeTranscript(env.desktopDir, 'sess-trash-sync', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T11:50:00Z', content: 'Hello' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T11:50:01Z', model: 'gemini-4-carbon-medium', content: 'Hi' },
    ]);

    const rig = createMockAgyAdapter({});
    const { daemon, baseUrl } = await startImportDaemon(env, { agy: rig.adapter, 'claude-code': rig.adapter });
    const addr = { baseUrl };

    const executeImport = async (): Promise<ExecuteImportResult> => {
      const res = await fetch(`${addr.baseUrl}/api/imports/execute`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'antigravity', externalId: 'sess-trash-sync' }),
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { ok: true; data: ExecuteImportResult }).data;
    };
    const scanFirst = async (): Promise<ImportCandidateSummary> => {
      const res = await fetch(`${addr.baseUrl}/api/imports/scan`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: true; data: ImportCandidateSummary[] };
      assert.equal(body.data.length, 1);
      return body.data[0];
    };

    const first = await executeImport();
    const afterImportScan = await scanFirst();
    assert.equal(afterImportScan.alreadyImported, true);
    assert.equal(afterImportScan.importedConversationId, first.conversation.id);

    const trashRes = await fetch(`${addr.baseUrl}/api/conversations/${first.conversation.id}`, { method: 'DELETE' });
    assert.equal(trashRes.status, 200);
    const afterTrashScan = await scanFirst();
    assert.equal(afterTrashScan.alreadyImported, false);
    assert.equal(afterTrashScan.importedConversationId, undefined);

    const second = await executeImport();
    assert.notEqual(second.conversation.id, first.conversation.id);
    assert.equal(second.pendingImportHandoff, true);
    const afterReimportScan = await scanFirst();
    assert.equal(afterReimportScan.alreadyImported, true);
    assert.equal(afterReimportScan.importedConversationId, second.conversation.id);

    await fetch(`${addr.baseUrl}/api/conversations/${second.conversation.id}`, { method: 'DELETE' });
    const emptyRes = await fetch(`${addr.baseUrl}/api/conversations/trash`, { method: 'DELETE' });
    assert.equal(emptyRes.status, 200);
    assert.equal(daemon.service.sessionPool.importStore.getSessionImportByConversationId(second.conversation.id), undefined);
    const afterEmptyScan = await scanFirst();
    assert.equal(afterEmptyScan.alreadyImported, false);

    const third = await executeImport();
    assert.notEqual(third.conversation.id, second.conversation.id);
  });

  it('forks imported Claude Code sessions with --fork-session, keeps externalSessionId unset pre-init, and syncs init/turn_error', async () => {
    const env = createImportEnv('mbot-import-cc-fork-');
    const writeClaudeJsonl = (extId: string) => {
      const projDir = path.join(env.claudeDir, 'proj');
      fs.mkdirSync(projDir, { recursive: true });
      const lines = [
        { type: 'user', cwd: env.workspaceRoot, timestamp: '2026-12-02T11:50:00Z', message: { role: 'user', content: `Task ${extId}` } },
        { type: 'assistant', timestamp: '2026-12-02T11:50:01Z', message: { role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Initial' }] } },
      ];
      fs.writeFileSync(path.join(projDir, `${extId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    };
    writeClaudeJsonl('cc-orig-ok');
    writeClaudeJsonl('cc-orig-err');

    let preInitExternalId: string | undefined = 'sentinel';
    let activeConvId = '';
    const agyRig = createMockAgyAdapter({});
    const ccRig = createMockClaudeForkRig({
      forkedIds: ['cc-forked-ok', 'cc-forked-err'],
      failOnTurn: new Set([1]),
      onBeforeInit: () => {
        if (activeConvId) preInitExternalId = daemon.service.store.getPartnerScopeSession(activeConvId, null, 'default')?.externalSessionId;
      },
    });
    const { daemon, baseUrl } = await startImportDaemon(env, { agy: agyRig.adapter, 'claude-code': ccRig.adapter });

    const importCc = async (externalId: string) => ((await (await fetch(`${baseUrl}/api/imports/execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: 'claude', externalId }),
    })).json()) as { ok: true; data: ExecuteImportResult }).data;

    const okImp = await importCc('cc-orig-ok');
    activeConvId = okImp.conversation.id;
    await fetch(`${baseUrl}/api/conversations/${okImp.conversation.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Continue forked' }),
    });
    await waitForPartnerReply(baseUrl, okImp.conversation.id, 2);
    assert.equal(preInitExternalId, undefined);
    assert.equal(ccRig.spawns[0].args[ccRig.spawns[0].args.indexOf('--resume') + 1], 'cc-orig-ok');
    assert.equal(ccRig.spawns[0].args.includes('--fork-session'), true);
    assert.equal(daemon.service.store.getPartnerScopeSession(okImp.conversation.id, null, 'default')?.externalSessionId, 'cc-forked-ok');

    const errImp = await importCc('cc-orig-err');
    activeConvId = '';
    await fetch(`${baseUrl}/api/conversations/${errImp.conversation.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Trigger error after init' }),
    });
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (daemon.service.store.getPartnerScopeSession(errImp.conversation.id, null, 'default')?.externalSessionId === 'cc-forked-err') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(ccRig.spawns[1].args.includes('--fork-session'), true);
    assert.equal(daemon.service.store.getPartnerScopeSession(errImp.conversation.id, null, 'default')?.externalSessionId, 'cc-forked-err');
  });

  it('parses Claude .jsonl agent-setting (last valid wins) and binds custom agent instead of default', async () => {
    const env = createImportEnv('mbot-import-cc-agent-');
    fs.writeFileSync(
      path.join(env.agentsDir, 'lead-orchestrator.md'),
      `---\nname: lead-orchestrator\ndescription: "Lead orchestrator"\n---\n\n# Lead Soul\nOrchestrate.\n`,
      'utf8',
    );
    const projDir = path.join(env.claudeDir, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    const lines = [
      { type: 'agent-setting', agentSetting: 'initial-agent' },
      { type: 'user', cwd: env.workspaceRoot, timestamp: '2026-12-02T11:50:00Z', message: { role: 'user', content: 'Plan DAG' } },
      { type: 'agent-setting', agent: '   ' },
      { type: 'agent-setting', name: 'lead-orchestrator' },
      { type: 'assistant', timestamp: '2026-12-02T11:50:01Z', message: { role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Planned' }] } },
    ];
    fs.writeFileSync(path.join(projDir, 'cc-agent-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const agyRig = createMockAgyAdapter({});
    const ccRig = createMockClaudeForkRig({ forkedIds: ['cc-forked-agent-1'] });
    const { baseUrl } = await startImportDaemon(env, { agy: agyRig.adapter, 'claude-code': ccRig.adapter });

    const scanRes = await fetch(`${baseUrl}/api/imports/scan`);
    assert.equal(scanRes.status, 200);
    const scanned = ((await scanRes.json()) as { ok: true; data: ImportCandidateSummary[] }).data;
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0].detectedAgent, 'lead-orchestrator');

    const execRes = await fetch(`${baseUrl}/api/imports/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'claude', externalId: 'cc-agent-1' }),
    });
    assert.equal(execRes.status, 200);
    const imported = ((await execRes.json()) as { ok: true; data: ExecuteImportResult }).data;
    assert.equal(imported.detectedAgent, 'lead-orchestrator');
    assert.equal(imported.partnerId, 'lead-orchestrator');
    assert.equal(imported.useDefaultAgent, false);
  });
});
