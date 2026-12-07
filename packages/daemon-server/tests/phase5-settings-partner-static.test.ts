/**
 * Purpose: Phase 5 HTTP/E2E integration tests for Workbench Settings, writable Partner CRUD, and single-port static SPA serving.
 * Context: Verifies .mbot/settings.json persistence + live permissionPolicy sync, Folder-per-Partner CRUD + recompilation, and static UI serving.
 * Exports/Usage: Executed via `node --test tests/phase5-settings-partner-static.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  type PartnerDetailRecord,
  type RegisteredPartnerRecord,
  type WorkbenchSettings,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createTempSandbox(withWebUi = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-phase5-test-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  if (withWebUi) {
    const distDir = path.join(root, 'packages', 'web-ui', 'dist');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>MBot Web UI</body></html>\n');
    fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log("mbot-ui");\n');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'top-secret');
  }
  return { root, partnersRootDir, stateDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createRecordingAdapter(harness: 'agy' | 'claude-code' = 'agy') {
  const openRequests: OpenPartnerSessionRequest[] = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `p5_${harness}_${++seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Omit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'ack' } as NormalizedTurnEvent);
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, openRequests };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Phase 5: Workbench Settings, Writable Partner CRUD & Single-Port Static SPA', () => {
  it('persists GET/PUT /api/settings to .mbot/settings.json and syncs permissionPolicy live into PartnerSessionPool', async () => {
    const { root, partnersRootDir, stateDir, dbPath } = createTempSandbox();
    const alphaDir = path.join(partnersRootDir, 'alpha');
    fs.mkdirSync(alphaDir, { recursive: true });
    fs.writeFileSync(
      path.join(alphaDir, 'manifest.json'),
      JSON.stringify({ id: 'alpha', name: 'Alpha', description: 'Worker', modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [] }),
    );
    fs.writeFileSync(path.join(alphaDir, 'SOUL.md'), 'Alpha instructions.\n');

    const rig = createRecordingAdapter('agy');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter }, autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();
      const getRes = await fetch(`${addr.baseUrl}/api/settings`);
      assert.equal(getRes.status, 200);
      const initial = ((await getRes.json()) as { ok: true; data: WorkbenchSettings }).data;
      assert.equal(initial.defaultCwd, root);
      assert.equal(initial.permissionPolicy, 'ask');
      assert.equal(initial.defaultHarness, 'agy');
      assert.deepEqual(initial.sidebarShortcuts, { partners: false, importSession: false, routines: false });

      const convRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_s1', kind: 'dm', title: 'Ask Turn', cwd: root, members: [{ partnerId: 'alpha', role: 'lead' }] }),
      });
      assert.equal(convRes.status, 201);
      await fetch(`${addr.baseUrl}/api/conversations/conv_s1/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'hello 1' }),
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(rig.openRequests[0]?.permissionPolicy, 'ask');

      const nextCwd = path.join(root, 'sub-workspace');
      const putRes = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultCwd: nextCwd, permissionPolicy: 'auto-allow', defaultHarness: 'claude-code',
          sidebarShortcuts: { partners: true, routines: true },
        }),
      });
      assert.equal(putRes.status, 200);
      const updated = ((await putRes.json()) as { ok: true; data: WorkbenchSettings }).data;
      assert.equal(updated.defaultCwd, nextCwd);
      assert.equal(updated.permissionPolicy, 'auto-allow');
      assert.equal(updated.defaultHarness, 'claude-code');
      assert.deepEqual(updated.sidebarShortcuts, { partners: true, importSession: false, routines: true });

      const diskSettings = JSON.parse(fs.readFileSync(path.join(stateDir, 'settings.json'), 'utf8')) as WorkbenchSettings;
      assert.equal(diskSettings.permissionPolicy, 'auto-allow');
      assert.equal(daemon.service.sessionPool.permissionPolicy, 'auto-allow');

      await fetch(`${addr.baseUrl}/api/conversations/conv_s1/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'hello 2' }),
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(rig.openRequests.at(-1)?.permissionPolicy, 'auto-allow');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }

    const rig2 = createRecordingAdapter('agy');
    const daemon2 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: rig2.adapter, 'claude-code': rig2.adapter }, autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    try {
      const addr2 = await daemon2.start();
      const reloaded = ((await (await fetch(`${addr2.baseUrl}/api/settings`)).json()) as { data: WorkbenchSettings }).data;
      assert.equal(reloaded.permissionPolicy, 'auto-allow');
      assert.equal(reloaded.defaultHarness, 'claude-code');
      assert.equal(daemon2.service.sessionPool.permissionPolicy, 'auto-allow');
    } finally {
      await daemon2.stop({ shutdownSessions: true });
    }
  });

  it('supports writable Partner CRUD, imported partner editing, recompilation sync, and built-in protection', async () => {
    const { root, partnersRootDir, stateDir, dbPath } = createTempSandbox();
    const importedDir = path.join(stateDir, 'partners', 'imported-scout');
    fs.mkdirSync(path.join(importedDir, 'skills', 'recon-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(importedDir, 'manifest.json'),
      JSON.stringify({
        id: 'imported-scout', name: 'Imported Scout', description: 'Imported agent',
        modelTier: 'inherit', nativeTools: ['read_file'], skills: ['recon-skill'], mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(importedDir, 'SOUL.md'), 'Initial imported soul.\n');
    fs.writeFileSync(path.join(importedDir, 'skills', 'recon-skill', 'SKILL.md'), '---\ndescription: Fast recon checklist\n---\n# Recon\n');

    const rigAgy = createRecordingAdapter('agy');
    const rigClaude = createRecordingAdapter('claude-code');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter }, autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();

      // Built-in default partner: editable (readOnly: false), canonicalized from default-agy/default-claude, delete-protected
      const builtInDetailRes = await fetch(`${addr.baseUrl}/api/partners/default-agy/detail`);
      assert.equal(builtInDetailRes.status, 200);
      const builtInDetail = ((await builtInDetailRes.json()) as { data: PartnerDetailRecord }).data;
      assert.equal(builtInDetail.id, 'default');
      assert.equal(builtInDetail.builtIn, true);
      assert.equal(builtInDetail.readOnly, false);

      const delBuiltInRes = await fetch(`${addr.baseUrl}/api/partners/default`, { method: 'DELETE' });
      assert.equal(delBuiltInRes.status, 400);
      const delLegacyBuiltInRes = await fetch(`${addr.baseUrl}/api/partners/default-agy`, { method: 'DELETE' });
      assert.equal(delLegacyBuiltInRes.status, 400);

      fs.mkdirSync(path.join(stateDir, 'skills', 'evidence-verification'), { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'skills', 'evidence-verification', 'SKILL.md'), '---\ndescription: Evidence check\n---\nVerify claims.\n');

      const putBuiltInRes = await fetch(`${addr.baseUrl}/api/partners/default`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'MBot (已定制)',
          description: 'Custom default assistant',
          modelTier: 'inherit',
          defaultModel: 'claude-opus-4-6',
          nativeTools: ['read_file', 'grep_search'],
          skillGrants: { 'shared:evidence-verification': { enabled: true, pinned: true } },
          soulMarkdown: '# Custom Default\nFollow strict repo architecture.\n',
          mcpConfig: { servers: { docs: { type: 'http', url: 'http://127.0.0.1:9999/mcp', warmup: false } } },
        }),
      });
      assert.equal(putBuiltInRes.status, 200);
      const updatedDefault = ((await putBuiltInRes.json()) as { data: PartnerDetailRecord }).data;
      assert.equal(updatedDefault.id, 'default');
      assert.equal(updatedDefault.builtIn, true);
      assert.equal(updatedDefault.readOnly, false);
      assert.equal(updatedDefault.manifest.defaultModel, 'claude-opus-4-6');
      assert.deepEqual(updatedDefault.manifest.mcpServers, ['docs']);
      assert.match(updatedDefault.soulMarkdown, /Follow strict repo architecture/);
      assert.match(fs.readFileSync(path.join(partnersRootDir, 'default', 'SOUL.md'), 'utf8'), /Follow strict repo architecture/);

      // Dispatching a conversation with default passes compiled SOUL.md (not bypassed) on Claude & AGY
      const defaultConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'conv_default_custom', kind: 'dm', title: 'Default Custom', cwd: root,
          defaultHarness: 'claude-code', members: [{ partnerId: 'default', role: 'lead' }],
        }),
      });
      assert.equal(defaultConvRes.status, 201);
      const defaultConv = ((await defaultConvRes.json()) as { data: { members: Array<{ partnerId: string }> } }).data;
      assert.equal(defaultConv.members[0]?.partnerId, 'default');
      await fetch(`${addr.baseUrl}/api/conversations/conv_default_custom/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Check default prompt' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigClaude.openRequests[0]?.sessionMode, 'custom-partner');
      assert.equal(rigClaude.openRequests[0]?.useDefaultAgent, false);
      assert.match(rigClaude.openRequests[0]?.artifact.subagentSpec.systemPrompt ?? '', /Follow strict repo architecture/);

      // POST create custom partner
      const createRes = await fetch(`${addr.baseUrl}/api/partners`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'writer-bot', name: 'Writer Bot', description: 'Drafts docs',
          defaultHarness: 'agy', modelTier: 'flash', harnessModels: { agy: 'gemini-2.5-flash' },
          nativeTools: ['read_file', 'write_file'], soulMarkdown: '# Writer\nDraft clear prose.\n',
          mcpConfig: { servers: { docs: { type: 'http', url: 'http://127.0.0.1:9999/mcp', warmup: false } } },
        }),
      });
      assert.equal(createRes.status, 201);
      const created = ((await createRes.json()) as { data: PartnerDetailRecord }).data;
      assert.equal(created.id, 'writer-bot');
      assert.equal(created.sourceOrigin, 'workspace');
      assert.deepEqual(created.manifest.mcpServers, ['docs']);
      assert.ok(fs.existsSync(path.join(partnersRootDir, 'writer-bot', 'manifest.json')));
      assert.ok(fs.existsSync(path.join(root, '.agents', 'agents.json')));

      // Duplicate POST returns 409
      const dupRes = await fetch(`${addr.baseUrl}/api/partners`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'writer-bot', name: 'Dup', description: 'd', modelTier: 'flash', nativeTools: ['read_file'], soulMarkdown: 'x' }),
      });
      assert.equal(dupRes.status, 409);

      // Add a private skill on disk and verify detail + PUT preservation
      fs.mkdirSync(path.join(partnersRootDir, 'writer-bot', 'skills', 'style-guide'), { recursive: true });
      fs.writeFileSync(path.join(partnersRootDir, 'writer-bot', 'skills', 'style-guide', 'SKILL.md'), '---\ndescription: House style\n---\nUse active voice.\n');
      const manifestWithSkill = JSON.parse(fs.readFileSync(path.join(partnersRootDir, 'writer-bot', 'manifest.json'), 'utf8')) as Record<string, unknown>;
      manifestWithSkill.skills = ['style-guide'];
      fs.writeFileSync(path.join(partnersRootDir, 'writer-bot', 'manifest.json'), `${JSON.stringify(manifestWithSkill, null, 2)}\n`);

      const detailBeforePut = ((await (await fetch(`${addr.baseUrl}/api/partners/writer-bot/detail`)).json()) as { data: PartnerDetailRecord }).data;
      assert.equal(detailBeforePut.mountedSkills[0]?.name, 'style-guide');
      assert.equal(detailBeforePut.mountedSkills[0]?.description, 'House style');

      // PUT update SOUL, tools, MCP, harnessModels, defaultHarness, defaultModel, defaultEffort
      const putRes = await fetch(`${addr.baseUrl}/api/partners/writer-bot`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Writer Bot v2', description: 'Senior technical writer',
          defaultHarness: 'claude-code', modelTier: 'pro',
          defaultModel: 'claude-sonnet-4-6', defaultEffort: 'high', defaultPermissionMode: 'accept-edits',
          harnessModels: { agy: 'gemini-2.5-pro', 'claude-code': 'claude-sonnet-4-5' },
          nativeTools: ['read_file', 'grep_search'], soulMarkdown: '# Writer v2\nUpdated concise style.\n',
          mcpConfig: { servers: { local_tool: { type: 'stdio', command: 'node', args: ['-v'] } } },
        }),
      });
      assert.equal(putRes.status, 200);
      const updated = ((await putRes.json()) as { data: PartnerDetailRecord }).data;
      assert.equal(updated.defaultHarness, 'claude-code');
      assert.notEqual(updated.runtimeEpochSha256, created.runtimeEpochSha256);
      assert.deepEqual(updated.manifest.skills, ['style-guide']);
      assert.deepEqual(updated.manifest.mcpServers, ['local_tool']);
      assert.equal(updated.manifest.harnessModels?.['claude-code'], 'claude-sonnet-4-5');
      assert.equal(updated.manifest.defaultModel, 'claude-sonnet-4-6');
      assert.equal(updated.manifest.defaultEffort, 'high');

      // PUT with null defaultModel / defaultEffort / defaultPermissionMode / harnessModels clears them cleanly
      const clearPutRes = await fetch(`${addr.baseUrl}/api/partners/writer-bot`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Writer Bot v2', description: 'Senior technical writer',
          defaultHarness: 'claude-code', modelTier: 'pro',
          defaultModel: null, defaultEffort: null, defaultPermissionMode: null,
          harnessModels: { agy: null, 'claude-code': null },
          nativeTools: ['read_file', 'grep_search'], soulMarkdown: '# Writer v2\nUpdated concise style.\n',
        }),
      });
      assert.equal(clearPutRes.status, 200);
      const clearedPartner = ((await clearPutRes.json()) as { data: PartnerDetailRecord }).data;
      assert.equal(clearedPartner.manifest.defaultModel, undefined);
      assert.equal(clearedPartner.manifest.defaultEffort, undefined);
      assert.equal(clearedPartner.manifest.defaultPermissionMode, undefined);
      assert.equal(clearedPartner.manifest.harnessModels, undefined);

      const partnersList = ((await (await fetch(`${addr.baseUrl}/api/partners`)).json()) as { data: RegisteredPartnerRecord[] }).data;
      const syncedWriter = partnersList.find((p) => p.partnerId === 'writer-bot');
      assert.ok(syncedWriter);
      assert.equal(syncedWriter.defaultHarness, 'claude-code');
      assert.equal(syncedWriter.defaultModel, undefined);
      assert.equal(syncedWriter.runtimeEpochSha256, clearedPartner.runtimeEpochSha256);

      // Imported partner detail & edit
      const impDetail = ((await (await fetch(`${addr.baseUrl}/api/partners/imported-scout/detail`)).json()) as { data: PartnerDetailRecord }).data;
      assert.equal(impDetail.sourceOrigin, 'imported');
      assert.equal(impDetail.mountedSkills[0]?.description, 'Fast recon checklist');
      const impPutRes = await fetch(`${addr.baseUrl}/api/partners/imported-scout`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Imported Scout Edited', description: 'Updated', modelTier: 'flash',
          nativeTools: ['read_file', 'bash'], soulMarkdown: 'Updated imported soul.\n',
        }),
      });
      assert.equal(impPutRes.status, 200);
      assert.equal(((await impPutRes.json()) as { data: PartnerDetailRecord }).data.manifest.name, 'Imported Scout Edited');

      // DELETE partner removes directory and SQLite entry
      const delRes = await fetch(`${addr.baseUrl}/api/partners/writer-bot`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const delData = ((await delRes.json()) as { data: { deleted: boolean; partnerId: string; deletedId: string } }).data;
      assert.equal(delData.deleted, true);
      assert.equal(delData.partnerId, 'writer-bot');
      assert.equal(delData.deletedId, 'writer-bot');
      assert.equal(fs.existsSync(path.join(partnersRootDir, 'writer-bot')), false);
      const afterDelDetail = await fetch(`${addr.baseUrl}/api/partners/writer-bot/detail`);
      assert.equal(afterDelDetail.status, 404);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('serves single-port static SPA assets, fallback routes, CORS PUT preflight, and JSON 404 for unknown /api/*', async () => {
    const { root, partnersRootDir, stateDir, dbPath } = createTempSandbox(true);
    const rig = createRecordingAdapter('agy');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter }, autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();

      const preflight = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'OPTIONS', headers: { Origin: 'http://127.0.0.1:5173' },
      });
      assert.equal(preflight.status, 204);
      assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /\bPUT\b/);

      const indexRes = await fetch(`${addr.baseUrl}/`);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await indexRes.text(), /MBot Web UI/);

      const assetRes = await fetch(`${addr.baseUrl}/assets/app.js`);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers.get('content-type') ?? '', /javascript/);
      assert.match(await assetRes.text(), /console\.log\("mbot-ui"\)/);

      const spaRes = await fetch(`${addr.baseUrl}/settings/partners`);
      assert.equal(spaRes.status, 200);
      assert.match(spaRes.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await spaRes.text(), /MBot Web UI/);

      const missingAssetRes = await fetch(`${addr.baseUrl}/assets/missing.js`);
      assert.equal(missingAssetRes.status, 404);

      const api404Res = await fetch(`${addr.baseUrl}/api/unknown`);
      assert.equal(api404Res.status, 404);
      const api404Json = (await api404Res.json()) as { ok: boolean; error: { code: string } };
      assert.equal(api404Json.ok, false);
      assert.equal(api404Json.error.code, 'NOT_FOUND');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
