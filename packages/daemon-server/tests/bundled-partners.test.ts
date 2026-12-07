/**
 * Purpose: Integration & static audit tests for bundled partner templates, first-run seeding, non-resurrection, and restore API.
 * Context: Verifies Track T14 Lane 1 (BundledPartnerSeeder, PartnerCrudService, /api/partners/bundled, /api/partners/restore-bundled).
 * Exports/Usage: Executed via `node --test tests/bundled-partners.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPartnerSourceBundle } from '@multiagent/agent-bridge';
import {
  PartnerManifestSchema,
  PartnerMcpConfigSchema,
  type HarnessAdapter,
  type HarnessId,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  type BundledPartnerTemplateSummary,
  type PartnerDetailRecord,
  type RegisteredPartnerRecord,
  type RestoreBundledPartnersResult,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-bundled-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createStubAdapter(harness: HarnessId): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `stub_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) { return { turnId: turnId ?? 'turn_1' }; },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

async function apiJson<T>(baseUrl: string, method: string, routePath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
  return { status: res.status, json };
}

function createSandboxDaemon(opts?: { preSeedWorkspaceDefault?: boolean; preSeedCustomMtcodeIn?: 'workspace' | 'state' }) {
  const root = makeTempDir();
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  if (opts?.preSeedWorkspaceDefault) {
    const defDir = path.join(partnersRootDir, 'default');
    fs.mkdirSync(defDir, { recursive: true });
    fs.writeFileSync(
      path.join(defDir, 'manifest.json'),
      JSON.stringify({
        id: 'default', name: 'Custom MBot', description: 'User custom default',
        modelTier: 'inherit', nativeTools: ['read_file'], skills: [], mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(defDir, 'SOUL.md'), '# Custom MBot\nDo not overwrite me.\n');
  }

  if (opts?.preSeedCustomMtcodeIn) {
    const targetBase = opts.preSeedCustomMtcodeIn === 'workspace' ? partnersRootDir : path.join(stateDir, 'partners');
    const mtDir = path.join(targetBase, 'mtcode');
    fs.mkdirSync(mtDir, { recursive: true });
    fs.writeFileSync(
      path.join(mtDir, 'manifest.json'),
      JSON.stringify({
        id: 'mtcode', name: 'My Custom MTCode', description: 'Operator customized mtcode',
        modelTier: 'inherit', nativeTools: ['read_file'], skills: [], mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(mtDir, 'SOUL.md'), '# My Custom MTCode\nPreserve operator tweaks.\n');
  }

  const daemon = createMbotDaemon({
    host: '127.0.0.1',
    port: 0,
    dbPath: path.join(stateDir, 'daemon.sqlite'),
    stateDir,
    workspaceRoot: root,
    partnersRootDir,
    registerAgentsJson: 'none',
    webUiDistDir: false,
    autoStartScheduler: false,
    sseKeepaliveMs: 0,
    brokerMode: 'in-process',
    adapters: { agy: createStubAdapter('agy'), 'claude-code': createStubAdapter('claude-code') },
  });
  return { root, partnersRootDir, stateDir, daemon };
}

describe('Track T14: Bundled partners seeding, non-resurrection, CRUD & restore', () => {
  it('seeds all 4 bundled partners on fresh stateDir and writes seeded-bundled-partners.json', async () => {
    const { stateDir, daemon } = createSandboxDaemon();
    try {
      const addr = await daemon.start();
      const partnersRes = await apiJson<RegisteredPartnerRecord[]>(addr.baseUrl, 'GET', '/api/partners');
      assert.equal(partnersRes.status, 200);
      const ids = (partnersRes.json.data ?? []).map((p) => p.partnerId);
      for (const expectedId of ['default', 'mtcode', 'lead-orchestrator', 'track-dispatcher']) {
        assert.ok(ids.includes(expectedId), `Expected seeded partner "${expectedId}" in /api/partners`);
      }

      for (const id of ['mtcode', 'lead-orchestrator', 'track-dispatcher']) {
        assert.equal(fs.existsSync(path.join(stateDir, 'partners', id, 'manifest.json')), true);
        assert.equal(fs.existsSync(path.join(stateDir, 'partners', id, 'SOUL.md')), true);
      }

      const ledgerPath = path.join(stateDir, 'seeded-bundled-partners.json');
      assert.equal(fs.existsSync(ledgerPath), true);
      const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
        version: number;
        seeded: Record<string, { seededAt: string }>;
      };
      assert.equal(ledger.version, 1);
      for (const id of ['default', 'mtcode', 'lead-orchestrator', 'track-dispatcher']) {
        assert.equal(typeof ledger.seeded[id]?.seededAt, 'string');
      }
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('does not resurrect a deleted bundled partner on reloadPartners() and allows editing/deleting non-default partners', async () => {
    const { stateDir, daemon } = createSandboxDaemon();
    try {
      const addr = await daemon.start();

      // default: editable (readOnly: false), delete-protected (BUILTIN_PARTNER_PROTECTED)
      const defDetail = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'GET', '/api/partners/default/detail');
      assert.equal(defDetail.status, 200);
      assert.equal(defDetail.json.data?.builtIn, true);
      assert.equal(defDetail.json.data?.readOnly, false);

      const delDefault = await apiJson(addr.baseUrl, 'DELETE', '/api/partners/default');
      assert.equal(delDefault.status, 400);
      assert.equal(delDefault.json.error?.code, 'BUILTIN_PARTNER_PROTECTED');

      const editDefault = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'PUT', '/api/partners/default', {
        name: 'MBot Custom', description: 'Edited default', modelTier: 'inherit',
        nativeTools: ['read_file'], soulMarkdown: '# MBot Custom\nUpdated prompt.\n',
      });
      assert.equal(editDefault.status, 200);
      assert.equal(editDefault.json.data?.manifest.name, 'MBot Custom');

      // mtcode: builtIn=false, readOnly=false, editable & deletable
      const mtDetail = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'GET', '/api/partners/mtcode/detail');
      assert.equal(mtDetail.status, 200);
      assert.equal(mtDetail.json.data?.builtIn, false);
      assert.equal(mtDetail.json.data?.readOnly, false);

      const editMt = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'PUT', '/api/partners/mtcode', {
        name: 'MTCode Edited', description: 'Customized mtcode', modelTier: 'inherit',
        nativeTools: ['read_file', 'run_command'], soulMarkdown: '# MTCode Edited\nCustom.\n',
      });
      assert.equal(editMt.status, 200);
      assert.equal(editMt.json.data?.manifest.name, 'MTCode Edited');

      const delMt = await apiJson(addr.baseUrl, 'DELETE', '/api/partners/mtcode');
      assert.equal(delMt.status, 200);
      assert.equal(fs.existsSync(path.join(stateDir, 'partners', 'mtcode')), false);

      // Reload MUST NOT resurrect deleted mtcode
      const reloaded = await apiJson<RegisteredPartnerRecord[]>(addr.baseUrl, 'POST', '/api/partners/reload');
      assert.equal(reloaded.status, 200);
      assert.equal((reloaded.json.data ?? []).some((p) => p.partnerId === 'mtcode'), false);
      assert.equal(fs.existsSync(path.join(stateDir, 'partners', 'mtcode')), false);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('never overwrites pre-existing custom partners in partnersRootDir or stateDir/partners', async () => {
    const wsCase = createSandboxDaemon({ preSeedWorkspaceDefault: true, preSeedCustomMtcodeIn: 'workspace' });
    try {
      const addr = await wsCase.daemon.start();
      const defDetail = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'GET', '/api/partners/default/detail');
      assert.equal(defDetail.json.data?.manifest.name, 'Custom MBot');
      assert.match(defDetail.json.data?.soulMarkdown ?? '', /Do not overwrite me/);

      const mtDetail = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'GET', '/api/partners/mtcode/detail');
      assert.equal(mtDetail.json.data?.manifest.name, 'My Custom MTCode');
      assert.match(mtDetail.json.data?.soulMarkdown ?? '', /Preserve operator tweaks/);
    } finally {
      await wsCase.daemon.stop({ shutdownSessions: true });
    }

    const stateCase = createSandboxDaemon({ preSeedCustomMtcodeIn: 'state' });
    try {
      const addr = await stateCase.daemon.start();
      const mtDetail = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'GET', '/api/partners/mtcode/detail');
      assert.equal(mtDetail.json.data?.manifest.name, 'My Custom MTCode');
      assert.match(mtDetail.json.data?.soulMarkdown ?? '', /Preserve operator tweaks/);
    } finally {
      await stateCase.daemon.stop({ shutdownSessions: true });
    }
  });

  it('supports GET /api/partners/bundled and POST /api/partners/restore-bundled (missing-only vs overwriteExisting)', async () => {
    const { daemon } = createSandboxDaemon();
    try {
      const addr = await daemon.start();

      // Initially all 4 installed
      const bundled1 = await apiJson<{ items: BundledPartnerTemplateSummary[] }>(addr.baseUrl, 'GET', '/api/partners/bundled');
      assert.equal(bundled1.status, 200);
      assert.deepEqual(
        bundled1.json.data?.items.map((i) => ({ id: i.id, protected: i.protected, installed: i.installed })),
        [
          { id: 'default', protected: true, installed: true },
          { id: 'mtcode', protected: false, installed: true },
          { id: 'lead-orchestrator', protected: false, installed: true },
          { id: 'track-dispatcher', protected: false, installed: true },
        ],
      );

      // Delete mtcode & customize lead-orchestrator
      assert.equal((await apiJson(addr.baseUrl, 'DELETE', '/api/partners/mtcode')).status, 200);
      assert.equal((await apiJson(addr.baseUrl, 'PUT', '/api/partners/lead-orchestrator', {
        name: 'Lead Custom', description: 'Tweaked lead', modelTier: 'inherit',
        nativeTools: ['read_file'], soulMarkdown: '# Lead Custom\nKeep my tweak.\n',
      })).status, 200);

      const bundled2 = await apiJson<{ items: BundledPartnerTemplateSummary[] }>(addr.baseUrl, 'GET', '/api/partners/bundled');
      const mtSummary = bundled2.json.data?.items.find((i) => i.id === 'mtcode');
      assert.equal(mtSummary?.installed, false);

      // Default restore (overwriteExisting: false) restores ONLY missing mtcode and skips customized lead-orchestrator
      const restoreMissing = await apiJson<RestoreBundledPartnersResult>(addr.baseUrl, 'POST', '/api/partners/restore-bundled', {});
      assert.equal(restoreMissing.status, 200);
      assert.deepEqual(restoreMissing.json.data?.restoredIds, ['mtcode']);
      assert.deepEqual(restoreMissing.json.data?.skippedIds, ['default', 'lead-orchestrator', 'track-dispatcher']);
      assert.deepEqual(restoreMissing.json.data?.bundledIds, ['default', 'mtcode', 'lead-orchestrator', 'track-dispatcher']);
      assert.equal(restoreMissing.json.data?.partners.some((p) => p.partnerId === 'mtcode'), true);

      const leadAfterMissingRestore = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'GET', '/api/partners/lead-orchestrator/detail');
      assert.equal(leadAfterMissingRestore.json.data?.manifest.name, 'Lead Custom');

      // Overwrite restore resets lead-orchestrator back to factory template
      const restoreOverwrite = await apiJson<RestoreBundledPartnersResult>(addr.baseUrl, 'POST', '/api/partners/restore-bundled', {
        partnerIds: ['lead-orchestrator'],
        overwriteExisting: true,
      });
      assert.equal(restoreOverwrite.status, 200);
      assert.deepEqual(restoreOverwrite.json.data?.restoredIds, ['lead-orchestrator']);
      assert.deepEqual(restoreOverwrite.json.data?.skippedIds, []);

      const leadReset = await apiJson<PartnerDetailRecord>(addr.baseUrl, 'GET', '/api/partners/lead-orchestrator/detail');
      assert.equal(leadReset.json.data?.manifest.name, 'lead-orchestrator');
      assert.match(leadReset.json.data?.soulMarkdown ?? '', /Pure-Thinking Async/);

      // Reject unknown bundled partner ID cleanly
      const badRestore = await apiJson(addr.baseUrl, 'POST', '/api/partners/restore-bundled', {
        partnerIds: ['nonexistent-template'],
      });
      assert.equal(badRestore.status, 400);
      assert.equal(badRestore.json.error?.code, 'VALIDATION_ERROR');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('static audit: bundled-partners/ contains 4 valid sanitized templates with zero leaks or hardcoded models', async () => {
    const bundledRoot = fileURLToPath(new URL('../bundled-partners', import.meta.url));
    const dirs = fs.readdirSync(bundledRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    assert.deepEqual(dirs, ['default', 'lead-orchestrator', 'mtcode', 'track-dispatcher']);

    for (const id of dirs) {
      const dir = path.join(bundledRoot, id);
      const manifestRaw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
      const soulRaw = fs.readFileSync(path.join(dir, 'SOUL.md'), 'utf8');
      const mcpRaw = fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8');

      const manifestObj = JSON.parse(manifestRaw) as Record<string, unknown>;
      const parsedManifest = PartnerManifestSchema.parse(manifestObj);
      assert.equal(parsedManifest.id, id);
      assert.equal(parsedManifest.modelTier, 'inherit');
      assert.equal(manifestObj.defaultModel, undefined);
      assert.equal(manifestObj.harnessModels, undefined);
      assert.equal(manifestObj.passiveModels, undefined);
      assert.deepEqual(parsedManifest.mcpServers, []);

      const parsedMcp = PartnerMcpConfigSchema.parse(JSON.parse(mcpRaw));
      assert.deepEqual(parsedMcp, { servers: {} });

      const bundle = await loadPartnerSourceBundle(dir);
      assert.equal(bundle.manifest.id, id);
      assert.ok(bundle.soulMarkdown.trim().length > 0);

      for (const content of [manifestRaw, soulRaw, mcpRaw]) {
        assert.equal(/\/Users\//.test(content), false, `Found /Users/ path leak in bundled-partners/${id}`);
        assert.equal(/castor/i.test(content), false, `Found castor reference in bundled-partners/${id}`);
        assert.equal(/codem0de/i.test(content), false, `Found codem0de typo in bundled-partners/${id}`);
      }
    }
  });
});
