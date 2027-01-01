/**
 * Purpose: Track T44 migration tests covering 28 Cindy bundled partners, 8 bundled groups, seeder lifecycle, non-resurrection, and HTTP restore API.
 * Context: Verifies agent-first-docs compliance (D7/D11), BundledGroupSeeder, MbotDaemonService startup order, and /api/groups/bundled* routes.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t44-bundled-cindy-migration.test.ts`.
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
  PartnerMcpConfigSchema,
  type HarnessAdapter,
  type HarnessId,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  BundledGroupTemplateSchema,
  createMbotDaemon,
  resolveBundledGroupCwd,
  resolveGroupDedicatedWorkspaceDir,
  type BundledGroupTemplateSummary,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type RegisteredPartnerRecord,
  type RestoreBundledGroupsResult,
} from '../src/index.ts';

const BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../bundled-partners', import.meta.url));
const BUNDLED_GROUPS_DIR = fileURLToPath(new URL('../bundled-groups', import.meta.url));

const EXPECTED_CINDY_PARTNERS: Readonly<Record<string, string>> = {
  rea: 'REA',
  prism: 'Prism',
  'x-intel': 'X 订阅官',
  'xhs-intel': '小红书订阅官',
  'github-monitor': 'GitHub',
  'gemini-quick-intel': 'Gemini 速查情报员',
  'gemini-deep-research': 'Gemini 深度研报官',
  'ops-steward': '运维管家',
  'sr-protocol': 'SR-协议',
  'sr-android': 'SR-Android',
  'sr-desktop': 'SR-Desktop',
  tunnelflow: 'TunnelFlow',
  cem: 'CEM',
};

const EXPECTED_PARTNER_SKILLS: Readonly<Record<string, readonly string[]>> = {
  'gemini-deep-research': ['gemini-research-exporter', 'ego-browser', 'vps-headless-gemini'],
  prism: ['prism-browser'],
  'x-intel': ['read-twitter', 'ego-browser'],
  'xhs-intel': ['ego-browser'],
  'ops-steward': ['cslite-remote'],
  rea: ['reverse-engineer-anything'],
};

const EXPECTED_BUNDLED_GROUPS: ReadonlyArray<{
  id: string;
  title: string;
  cwdTemplate: string;
  extraDirTemplates: readonly string[];
  replyMode: 'lead';
  members: readonly string[];
}> = [
  {
    id: 'screen-remote',
    title: 'Screen Remote',
    cwdTemplate: '~/IDEA.localized/Screen-Remote',
    extraDirTemplates: ['~/IDEA.localized/Screen-Remote'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'sr-protocol', 'sr-desktop', 'sr-android'],
  },
  {
    id: 'tunnelflow-dev',
    title: 'TunnelFlow',
    cwdTemplate: '~/IDEA.localized/TunnelFlow',
    extraDirTemplates: ['~/IDEA.localized/TunnelFlow'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'tunnelflow'],
  },
  {
    id: 'cem-dev',
    title: 'cloudflare-email-manager',
    cwdTemplate: '~/IDEA.localized/cloudflare-email-manager',
    extraDirTemplates: ['~/IDEA.localized/cloudflare-email-manager'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'cem'],
  },
  {
    id: 'ops-hub',
    title: '服务器与软件运维',
    cwdTemplate: '~',
    extraDirTemplates: ['~/IDEA.localized/cliproxyapi', '~/IDEA.localized/Clash-Rule-Custom'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'ops-steward'],
  },
  {
    id: 'intel-center',
    title: '情报中心',
    cwdTemplate: '~',
    extraDirTemplates: [],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'github-monitor', 'x-intel', 'xhs-intel', 'gemini-quick-intel', 'gemini-deep-research'],
  },
  {
    id: 'mbot-core',
    title: 'MBot 核心开发群',
    cwdTemplate: '~/IDEA.localized/multiagent-orchestration',
    extraDirTemplates: ['~/IDEA.localized/multiagent-orchestration'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'research-auditor', 'track-dispatcher', 'default', 'lead-code'],
  },
  {
    id: 'quant-research',
    title: '投研与量化群',
    cwdTemplate: '~/IDEA.localized/gate',
    extraDirTemplates: ['~/IDEA.localized/gate'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'gemini-quick-intel', 'gemini-deep-research'],
  },
  {
    id: 'cross-collab',
    title: '跨界协作',
    cwdTemplate: '~',
    extraDirTemplates: [],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'default'],
  },
  {
    id: 'aura-dev',
    title: 'Aura',
    cwdTemplate: '~/IDEA.localized/Aura',
    extraDirTemplates: ['~/IDEA.localized/Aura'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'aura'],
  },
  {
    id: 'castor-dev',
    title: 'Castor',
    cwdTemplate: '~/IDEA.localized/Castor',
    extraDirTemplates: ['~/IDEA.localized/Castor'],
    replyMode: 'lead',
    members: ['lead-orchestrator', 'castor'],
  },
];

const VERBATIM_CJK_ALLOWLIST = [
  ...Object.values(EXPECTED_CINDY_PARTNERS).filter((name) => /[\u4e00-\u9fff]/.test(name)),
  '服务器与软件运维',
  '情报中心',
  '开发文档-专题-UI-设计.md',
].sort((a, b) => b.length - a.length);

const SECRET_OR_IP_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
];

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t44-'): string {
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
      const sessionId = `t44_${harness}_${++seq}`;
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

function createSandbox(opts?: { root?: string; seedOptionalBundled?: boolean; bundledGroupsDir?: string }) {
  const root = opts?.root ?? makeTempDir();
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const daemon = createMbotDaemon({
    host: '127.0.0.1',
    port: 0,
    dbPath: path.join(stateDir, 'daemon.sqlite'),
    stateDir,
    workspaceRoot: root,
    partnersRootDir,
    ...(opts?.bundledGroupsDir ? { bundledGroupsDir: opts.bundledGroupsDir } : {}),
    ...(opts?.seedOptionalBundled !== undefined ? { seedOptionalBundled: opts.seedOptionalBundled } : {}),
    registerAgentsJson: 'none',
    webUiDistDir: false,
    autoStartScheduler: false,
    sseKeepaliveMs: 0,
    brokerMode: 'in-process',
    adapters: { agy: createStubAdapter('agy'), 'claude-code': createStubAdapter('claude-code') },
  });
  return { root, partnersRootDir, stateDir, daemon };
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

function stripAllowlistedCjk(text: string): string {
  let remaining = text;
  for (const token of VERBATIM_CJK_ALLOWLIST) {
    remaining = remaining.split(token).join(' ');
  }
  return remaining;
}

describe('Track T44: Curated bundled partners & groups migration', () => {
  it('validates all 13 curated specialist partners for schema, defaults, equipped skills/MCP, D7, secrets/IPs, and D11', async () => {
    for (const [id, expectedName] of Object.entries(EXPECTED_CINDY_PARTNERS)) {
      const dir = path.join(BUNDLED_PARTNERS_DIR, id);
      assert.equal(fs.existsSync(dir), true, `Missing bundled partner dir: ${id}`);

      const bundle = await loadPartnerSourceBundle(dir);
      const { manifest, soulMarkdown, mcpConfig } = bundle;
      assert.equal(manifest.id, id);
      assert.equal(manifest.name, expectedName);
      assert.equal(manifest.defaultHarness, 'agy');
      if (id === 'rea') {
        assert.equal(manifest.defaultModel, undefined);
        assert.equal(manifest.defaultEffort, 'high');
      } else {
        assert.equal(manifest.defaultModel, 'gemini-4-hydrogen');
        assert.equal(manifest.defaultEffort, 'medium');
      }
      assert.equal(manifest.defaultPermissionMode, 'bypass');
      assert.equal(manifest.mainAgent, true);
      assert.equal(manifest.subagent, true);
      assert.equal(manifest.inheritCustomizations, false);
      assert.equal(manifest.skillMode, 'allowlist');
      assert.equal(manifest.mcpMode, 'allowlist');
      assert.deepEqual(manifest.skills, EXPECTED_PARTNER_SKILLS[id] ?? []);

      const mcpRaw = fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8');
      if (id === 'prism') {
        assert.deepEqual(manifest.mcpServers, ['custom_prism']);
        assert.equal(Boolean(PartnerMcpConfigSchema.parse(JSON.parse(mcpRaw)).servers.custom_prism), true);
        assert.equal(Boolean(mcpConfig.servers.custom_prism), true);
        assert.equal(Boolean(bundle.privateSkillDirs['prism-browser']), true);
      } else if (id === 'rea') {
        assert.deepEqual(manifest.mcpServers, ['rea']);
        assert.equal(Boolean(PartnerMcpConfigSchema.parse(JSON.parse(mcpRaw)).servers.rea), true);
        assert.equal(Boolean(mcpConfig.servers.rea), true);
        assert.equal(Boolean(bundle.privateSkillDirs['reverse-engineer-anything']), true);
      } else {
        assert.deepEqual(manifest.mcpServers, []);
        assert.deepEqual(PartnerMcpConfigSchema.parse(JSON.parse(mcpRaw)), { servers: {} });
        assert.deepEqual(mcpConfig, { servers: {} });
      }
      if (id === 'ops-steward' || id === 'github-monitor') {
        assert.equal(/\.cindy\/memory\//.test(soulMarkdown), false, `Legacy .cindy/memory/ ref in ${id}/SOUL.md`);
      }

      const manifestRaw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
      for (const content of [manifestRaw, soulMarkdown, mcpRaw]) {
        assert.equal(/\/Users\//.test(content), false, `D7 violation (/Users/) in bundled-partners/${id}`);
        for (const pat of SECRET_OR_IP_PATTERNS) {
          assert.equal(pat.test(content), false, `Secret/private-IP leak (${pat}) in bundled-partners/${id}`);
        }
      }

      const strippedSoul = stripAllowlistedCjk(soulMarkdown);
      const strayCjk = strippedSoul.match(/[\u4e00-\u9fff]+/g);
      assert.equal(
        strayCjk,
        null,
        `D11 violation: unexpected CJK prose in bundled-partners/${id}/SOUL.md: ${JSON.stringify(strayCjk)}`,
      );
    }
  });

  it('validates all 5 bundled group templates, member & workflow resolution, and zero /Users/ leaks', () => {
    const files = fs.readdirSync(BUNDLED_GROUPS_DIR).filter((f) => f.endsWith('.json')).sort();
    const expectedIds = EXPECTED_BUNDLED_GROUPS.map((g) => g.id).sort();
    assert.deepEqual(files.map((f) => path.basename(f, '.json')), expectedIds);

    const bundledPartnerIds = new Set(
      fs.readdirSync(BUNDLED_PARTNERS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
    );

    for (const expected of EXPECTED_BUNDLED_GROUPS) {
      const rawText = fs.readFileSync(path.join(BUNDLED_GROUPS_DIR, `${expected.id}.json`), 'utf8');
      assert.equal(/\/Users\//.test(rawText), false, `D7 violation (/Users/) in bundled-groups/${expected.id}.json`);
      const tpl = BundledGroupTemplateSchema.parse(JSON.parse(rawText));
      assert.equal(tpl.id, expected.id);
      assert.equal(tpl.title, expected.title);
      assert.equal(tpl.cwdTemplate, expected.cwdTemplate);
      assert.deepEqual(tpl.extraDirTemplates, expected.extraDirTemplates);
      assert.equal(tpl.replyMode, expected.replyMode);
      assert.equal(tpl.members[0]?.role, 'lead');
      assert.deepEqual(tpl.members.map((m) => m.partnerId), expected.members);
      const memberSet = new Set(tpl.members.map((m) => m.partnerId));
      for (const member of tpl.members) {
        assert.ok(bundledPartnerIds.has(member.partnerId), `Missing bundled partner "${member.partnerId}" for group "${tpl.id}"`);
      }
      for (const stage of tpl.defaultWorkflow?.stages ?? []) {
        if (stage.ownerPartnerId) {
          assert.ok(bundledPartnerIds.has(stage.ownerPartnerId), `Dangling workflow owner "${stage.ownerPartnerId}" in "${tpl.id}"`);
          assert.ok(memberSet.has(stage.ownerPartnerId), `Workflow owner "${stage.ownerPartnerId}" not a member of "${tpl.id}"`);
        }
      }
    }
  });

  it('skips optional bundled partner & group seeding when seedOptionalBundled is false', async () => {
    const { daemon, stateDir } = createSandbox({ seedOptionalBundled: false });
    try {
      const addr = await daemon.start();
      const partnersRes = await apiJson<RegisteredPartnerRecord[]>(addr.baseUrl, 'GET', '/api/partners');
      assert.equal(partnersRes.status, 200);
      assert.deepEqual((partnersRes.json.data ?? []).map((p) => p.partnerId), ['default', 'memory-curator']);

      const convRes = await apiJson<ConversationRecord[]>(addr.baseUrl, 'GET', '/api/conversations');
      assert.equal(convRes.status, 200);
      assert.equal((convRes.json.data ?? []).length, 0);
      assert.equal(fs.existsSync(path.join(stateDir, 'seeded-bundled-groups.json')), false);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('resolves cwdTemplate (~ and missing-dir fallback) and seeds all 5 groups once without origin', async () => {
    const customGroupsDir = makeTempDir('mbot-t44-groups-');
    const workspaceRoot = makeTempDir('mbot-t44-ws-');
    assert.equal(resolveBundledGroupCwd('~', workspaceRoot), os.homedir());
    assert.equal(resolveBundledGroupCwd('~/nonexistent-t44-dir-99999', workspaceRoot), path.resolve(workspaceRoot));

    const existingProjectDir = makeTempDir('mbot-t44-proj-');
    fs.writeFileSync(
      path.join(customGroupsDir, 'fallback-check.json'),
      JSON.stringify({
        id: 'fallback-check',
        title: 'Fallback Check',
        description: 'Tests dedicated workspace cwd and extraDirTemplates',
        replyMode: 'mentioned',
        cwdTemplate: '~/nonexistent-t44-dir-99999',
        extraDirTemplates: ['~', existingProjectDir, '~/nonexistent-t44-dir-99999'],
        members: [
          { partnerId: 'default', role: 'lead' },
          { partnerId: 'ops-steward', role: 'specialist' },
        ],
      }),
    );

    const customSandbox = createSandbox({ root: workspaceRoot, bundledGroupsDir: customGroupsDir });
    try {
      const addr = await customSandbox.daemon.start();
      const convRes = await apiJson<ConversationRecord[]>(addr.baseUrl, 'GET', '/api/conversations');
      assert.equal(convRes.status, 200);
      const fallbackConv = (convRes.json.data ?? []).find((c) => c.id === 'conv_bundled_fallback-check');
      assert.ok(fallbackConv);
      assert.equal(fallbackConv.cwd, resolveGroupDedicatedWorkspaceDir(customSandbox.stateDir, 'conv_bundled_fallback-check'));
      assert.equal(fs.existsSync(fallbackConv.cwd), true);
      assert.deepEqual(fallbackConv.meta?.extraDirs, [existingProjectDir]);
    } finally {
      await customSandbox.daemon.stop({ shutdownSessions: true });
    }

    const { daemon, stateDir } = createSandbox();
    try {
      const addr = await daemon.start();
      const convRes = await apiJson<ConversationRecord[]>(addr.baseUrl, 'GET', '/api/conversations');
      assert.equal(convRes.status, 200);
      const groups = (convRes.json.data ?? []).filter((c) => c.kind === 'group');
      assert.equal(groups.length, EXPECTED_BUNDLED_GROUPS.length);

      for (const expected of EXPECTED_BUNDLED_GROUPS) {
        const conv = groups.find((g) => g.id === `conv_bundled_${expected.id}`);
        assert.ok(conv, `Missing seeded group conv_bundled_${expected.id}`);
        assert.equal(conv.title, expected.title);
        assert.equal(conv.replyMode, expected.replyMode);
        assert.equal(conv.cwd, resolveGroupDedicatedWorkspaceDir(stateDir, conv.id));
        assert.equal(fs.existsSync(conv.cwd), true);
        assert.notEqual(conv.cwd, os.homedir());
        const expectedExistingExtraDirs = expected.extraDirTemplates
          .map((t) => (t.startsWith('~/') ? path.join(os.homedir(), t.slice(2)) : t))
          .filter((dir) => {
            try { return fs.statSync(dir).isDirectory(); } catch { return false; }
          });
        if (expectedExistingExtraDirs.length > 0) {
          assert.deepEqual(conv.meta?.extraDirs, expectedExistingExtraDirs);
        } else {
          assert.equal(conv.meta?.extraDirs, undefined);
        }
        assert.equal(conv.meta?.bundledGroupId, expected.id);
        assert.equal(conv.meta?.origin, undefined);
        assert.equal(conv.members[0]?.partnerId, expected.members[0]);
        assert.equal(conv.members[0]?.role, 'lead');
        assert.deepEqual(conv.members.map((m) => m.partnerId), expected.members);
      }

      const ledgerPath = path.join(stateDir, 'seeded-bundled-groups.json');
      assert.equal(fs.existsSync(ledgerPath), true);
      const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
        version: number;
        seeded: Record<string, { seededAt: string }>;
      };
      assert.equal(ledger.version, 1);
      for (const expected of EXPECTED_BUNDLED_GROUPS) {
        assert.equal(typeof ledger.seeded[expected.id]?.seededAt, 'string');
      }
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('persists group edits and never resurrects soft-trashed or permanently deleted groups on restart', async () => {
    const root = makeTempDir('mbot-t44-restart-');
    const first = createSandbox({ root });
    try {
      const addr = await first.daemon.start();
      // Edit ops-hub title & replyMode
      const editRes = await apiJson<ConversationRecord>(
        addr.baseUrl,
        'PATCH',
        '/api/conversations/conv_bundled_ops-hub/group-settings',
        { title: 'Custom Ops Hub', replyMode: 'all' },
      );
      assert.equal(editRes.status, 200);

      // Soft-trash intel-center
      const trashRes = await apiJson(addr.baseUrl, 'DELETE', '/api/conversations/conv_bundled_intel-center');
      assert.equal(trashRes.status, 200);

      // Permanently delete tunnelflow-dev
      const permRes = await apiJson(
        addr.baseUrl,
        'DELETE',
        '/api/conversations/conv_bundled_tunnelflow-dev?permanent=true',
      );
      assert.equal(permRes.status, 200);
    } finally {
      await first.daemon.stop({ shutdownSessions: true });
    }

    const second = createSandbox({ root });
    try {
      const addr = await second.daemon.start();
      const convRes = await apiJson<ConversationRecord[]>(addr.baseUrl, 'GET', '/api/conversations');
      assert.equal(convRes.status, 200);
      const active = (convRes.json.data ?? []).filter((c) => !c.trashedAt);

      const opsHub = active.find((c) => c.id === 'conv_bundled_ops-hub');
      assert.equal(opsHub?.title, 'Custom Ops Hub');
      assert.equal(opsHub?.replyMode, 'all');

      assert.equal(active.some((c) => c.id === 'conv_bundled_intel-center'), false);
      assert.equal(active.some((c) => c.id === 'conv_bundled_tunnelflow-dev'), false);

      // GET /api/groups/bundled accurately reports installed: false for trashed & permanently deleted groups
      const bundledRes = await apiJson<{ groups: BundledGroupTemplateSummary[] }>(
        addr.baseUrl,
        'GET',
        '/api/groups/bundled',
      );
      assert.equal(bundledRes.status, 200);
      const byId = new Map((bundledRes.json.data?.groups ?? []).map((g) => [g.id, g]));
      assert.equal(byId.get('ops-hub')?.installed, true);
      assert.equal(byId.get('ops-hub')?.conversationId, 'conv_bundled_ops-hub');
      assert.equal(byId.get('intel-center')?.installed, false);
      assert.equal(byId.get('intel-center')?.conversationId, null);
      assert.equal(byId.get('tunnelflow-dev')?.installed, false);
      assert.equal(byId.get('tunnelflow-dev')?.conversationId, null);
    } finally {
      await second.daemon.stop({ shutdownSessions: true });
    }
  });

  it('restores trashed/deleted groups, auto-restores missing member partners, supports overwriteExisting, emits SSE, and validates input', async () => {
    const { daemon } = createSandbox();
    const events: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.subscribeStream((env) => events.push(env));

    try {
      const addr = await daemon.start();

      // Customize ops-hub
      assert.equal(
        (await apiJson(addr.baseUrl, 'PATCH', '/api/conversations/conv_bundled_ops-hub/group-settings', {
          title: 'Ops Edited',
          replyMode: 'all',
        })).status,
        200,
      );

      // Soft-trash intel-center
      assert.equal((await apiJson(addr.baseUrl, 'DELETE', '/api/conversations/conv_bundled_intel-center')).status, 200);

      // Delete tunnelflow partner + permanently delete tunnelflow-dev group
      assert.equal((await apiJson(addr.baseUrl, 'DELETE', '/api/partners/tunnelflow')).status, 200);
      assert.equal(
        (await apiJson(addr.baseUrl, 'DELETE', '/api/conversations/conv_bundled_tunnelflow-dev?permanent=true')).status,
        200,
      );

      // Delete cem partner + permanently delete cem-dev group
      assert.equal((await apiJson(addr.baseUrl, 'DELETE', '/api/partners/cem')).status, 200);
      assert.equal(
        (await apiJson(addr.baseUrl, 'DELETE', '/api/conversations/conv_bundled_cem-dev?permanent=true')).status,
        200,
      );

      // With restoreMissingPartners: false, restoring cem-dev fails (only 1 partner left) and does NOT restore cem
      const failRestore = await apiJson(addr.baseUrl, 'POST', '/api/groups/restore-bundled', {
        groupIds: ['cem-dev'],
        restoreMissingPartners: false,
      });
      assert.equal(failRestore.status, 400);
      const partnersBefore = await apiJson<RegisteredPartnerRecord[]>(addr.baseUrl, 'GET', '/api/partners');
      assert.equal((partnersBefore.json.data ?? []).some((p) => p.partnerId === 'cem'), false);

      // Restore all with default flags (restoreMissingPartners !== false, overwriteExisting: false)
      const eventsBefore = events.length;
      const restoreAll = await apiJson<RestoreBundledGroupsResult>(
        addr.baseUrl,
        'POST',
        '/api/groups/restore-bundled',
        {},
      );
      assert.equal(restoreAll.status, 200);
      assert.deepEqual(
        [...(restoreAll.json.data?.restoredIds ?? [])].sort(),
        ['cem-dev', 'intel-center', 'tunnelflow-dev'],
      );
      assert.equal(restoreAll.json.data?.skippedIds.includes('ops-hub'), true);
      assert.deepEqual(
        [...(restoreAll.json.data?.restoredPartnerIds ?? [])].sort(),
        ['cem', 'tunnelflow'],
      );

      // Restored groups have full members and ops-hub kept custom title/replyMode
      const convs = restoreAll.json.data?.conversations ?? [];
      assert.equal(convs.find((c) => c.id === 'conv_bundled_ops-hub')?.title, 'Ops Edited');
      assert.equal(convs.find((c) => c.id === 'conv_bundled_ops-hub')?.replyMode, 'all');
      assert.deepEqual(
        convs.find((c) => c.id === 'conv_bundled_tunnelflow-dev')?.members.map((m) => m.partnerId),
        ['lead-orchestrator', 'tunnelflow'],
      );
      assert.deepEqual(
        convs.find((c) => c.id === 'conv_bundled_cem-dev')?.members.map((m) => m.partnerId),
        ['lead-orchestrator', 'cem'],
      );
      assert.equal(convs.some((c) => c.id === 'conv_bundled_intel-center' && !c.trashedAt), true);

      // Verify SSE conversation_upserted emitted for restored groups
      const upsertedGroupIds = new Set(
        events
          .slice(eventsBefore)
          .filter((e) => e.payload.type === 'conversation_upserted')
          .map((e) => e.conversationId),
      );
      for (const restoredId of ['conv_bundled_intel-center', 'conv_bundled_tunnelflow-dev', 'conv_bundled_cem-dev']) {
        assert.equal(upsertedGroupIds.has(restoredId), true, `Expected SSE conversation_upserted for ${restoredId}`);
      }

      // Overwrite existing resets ops-hub back to factory defaults
      const overwriteRes = await apiJson<RestoreBundledGroupsResult>(
        addr.baseUrl,
        'POST',
        '/api/groups/restore-bundled',
        { groupIds: ['ops-hub'], overwriteExisting: true },
      );
      assert.equal(overwriteRes.status, 200);
      assert.deepEqual(overwriteRes.json.data?.restoredIds, ['ops-hub']);
      const resetOps = overwriteRes.json.data?.conversations.find((c) => c.id === 'conv_bundled_ops-hub');
      assert.equal(resetOps?.title, '服务器与软件运维');
      assert.equal(resetOps?.replyMode, 'lead');

      // Reject unknown groupIds and invalid body types with 400 VALIDATION_ERROR
      const badUnknown = await apiJson(addr.baseUrl, 'POST', '/api/groups/restore-bundled', {
        groupIds: ['nonexistent-group'],
      });
      assert.equal(badUnknown.status, 400);
      assert.equal(badUnknown.json.error?.code, 'VALIDATION_ERROR');

      const badType = await apiJson(addr.baseUrl, 'POST', '/api/groups/restore-bundled', {
        overwriteExisting: 'yes',
      });
      assert.equal(badType.status, 400);
      assert.equal(badType.json.error?.code, 'VALIDATION_ERROR');
    } finally {
      unsub();
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
