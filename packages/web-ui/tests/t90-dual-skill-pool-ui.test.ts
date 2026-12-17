/**
 * Purpose: Unit, mock-HTTP store integration, SSR UI, and budget tests for Track T90 Part C (Dual Skill Pool UI & Client).
 * Context: Verifies Global vs Bot Shared Pool normalization, Partner Capabilities/Grants dual-pool picker, and Capabilities Hub selectors.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t90-dual-skill-pool-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import { normalizeCapabilitiesSnapshot } from '../src/api/daemonClientPhase7.ts';
import { formatSkillSourceBadge } from '../src/features/composer/composerSkills.ts';
import {
  createBlankPartnerDraft,
  draftToUpsertPartnerInput,
} from '../src/features/partners/partnerEditorModel.ts';
import {
  buildSkillGrantTogglePatch,
  buildSkillPinTogglePatch,
  mergePartnerSkillPoolItems,
} from '../src/features/partners/partnerSettingsModel.ts';
import { buildAbstractCapabilities, filterAbstractCapabilities } from '../src/features/settings/capabilitiesModel.ts';
import { createDaemonStore, daemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type {
  CapabilitySkillRecord,
  DiscoveredSkillSummary,
  PartnerDetailRecord,
  RegisteredPartnerRecord,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) { this.url = url; }
  addEventListener(): void {}
  close(): void { this.readyState = 2; }
}

function withMemoryStorage<T>(fn: () => Promise<T> | T): Promise<T> {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  return Promise.resolve(fn()).finally(() => {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function makeSkill(id: string, pool?: 'global' | 'bot', name = id): CapabilitySkillRecord {
  return {
    id,
    name,
    description: `${id} description`,
    contentSha256: `sha-${id}`,
    resourceFiles: ['SKILL.md'],
    ...(pool ? { pool } : {}),
  };
}

function startDualPoolMockServer() {
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const globalSkills: CapabilitySkillRecord[] = [
    makeSkill('code-audit', 'global', 'Code Audit'),
    makeSkill('ego-browser', 'global', 'Global Ego'),
  ];
  const botSkills: CapabilitySkillRecord[] = [
    makeSkill('ego-browser', 'bot', 'Bot Ego'),
    makeSkill('gemini-research-exporter', 'bot', 'Research Exporter'),
  ];
  const discovered: DiscoveredSkillSummary[] = [
    {
      id: 'prism-browser',
      name: 'Prism Browser',
      description: 'Browser automation',
      source: 'workspace',
      sourceDir: '.agents/skills/prism-browser',
      skillMdPath: '.agents/skills/prism-browser/SKILL.md',
      disableModelInvocation: false,
      imported: false,
    },
    {
      id: 'gemini-research-exporter',
      name: 'Research Exporter',
      description: 'Bot pool exporter',
      source: 'bot-pool',
      sourceDir: 'bot-skills/gemini-research-exporter',
      skillMdPath: 'bot-skills/gemini-research-exporter/SKILL.md',
      disableModelInvocation: false,
      imported: true,
    },
  ];
  let partner: RegisteredPartnerRecord = {
    partnerId: 'deep-research',
    name: 'Deep Research',
    description: 'Research bot',
    builtIn: false,
    defaultHarness: 'agy',
    modelTier: 'pro',
    allowedTools: ['read_file'],
    skills: ['gemini-research-exporter'],
    mcpServers: [],
    skillGrants: { 'gemini-research-exporter': { enabled: true, pinned: true } },
    runtimeEpochSha256: 'epoch-1',
    updatedAt: '2026-12-10T00:00:00Z',
  };
  let partnerDetail: PartnerDetailRecord = {
    id: 'deep-research',
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'epoch-1',
    manifest: {
      id: 'deep-research',
      name: 'Deep Research',
      description: 'Research bot',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      skills: [...partner.skills],
      mcpServers: [],
      skillGrants: { ...partner.skillGrants },
    },
    soulMarkdown: '# Deep Research',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({ method: req.method ?? 'GET', path: `${url.pathname}${url.search}`, body });
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/capabilities') {
        res.end(JSON.stringify({ ok: true, data: { skills: globalSkills, botSkills, mcpServers: [] } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/capabilities/skills') {
        res.end(JSON.stringify({ ok: true, data: { items: discovered } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/capabilities/skills') {
        const created = makeSkill(String(body.id), body.pool === 'bot' ? 'bot' : 'global', String(body.name ?? body.id));
        if (created.pool === 'bot') botSkills.push(created);
        else globalSkills.push(created);
        if (typeof body.partnerId === 'string' && body.partnerId === 'deep-research') {
          const nextSkills = Array.from(new Set([...partner.skills, created.id]));
          partner = { ...partner, skills: nextSkills };
          partnerDetail = {
            ...partnerDetail,
            manifest: { ...partnerDetail.manifest, skills: nextSkills },
          };
        }
        res.end(JSON.stringify({ ok: true, data: created }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/capabilities/skills/import') {
        const imported = makeSkill(String(body.id), body.pool === 'bot' ? 'bot' : 'global', String(body.id));
        if (imported.pool === 'bot') botSkills.push(imported);
        else globalSkills.push(imported);
        res.end(JSON.stringify({ ok: true, data: { skill: imported } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/capabilities/import-local') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            scanned: { skills: [makeSkill('local-bot-skill')], mcpServers: [] },
            imported: { skills: body.dryRun ? [] : ['local-bot-skill'], mcpServers: [] },
          },
        }));
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/capabilities/skills/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        const poolParam = url.searchParams.get('pool');
        if (poolParam !== 'global') {
          const idx = botSkills.findIndex((s) => s.id === id);
          if (idx >= 0) botSkills.splice(idx, 1);
        }
        if (poolParam !== 'bot') {
          const idx = globalSkills.findIndex((s) => s.id === id);
          if (idx >= 0) globalSkills.splice(idx, 1);
        }
        res.end(JSON.stringify({ ok: true, data: { deleted: true } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/partners') {
        res.end(JSON.stringify({ ok: true, data: [partner] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/partners/deep-research/detail') {
        res.end(JSON.stringify({ ok: true, data: partnerDetail }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        res.end(JSON.stringify({ ok: true, data: { status: 'ok', activeSessions: 0, latestSeq: 0, broker: { healthy: true } } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, data: [] }));
    });
  });

  return { server, requests, globalSkills, botSkills };
}

test('normalizeCapabilitiesSnapshot and daemonClientPhase7 normalize dual pools and pool delete queries', async () => {
  const normalized = normalizeCapabilitiesSnapshot({
    skills: [makeSkill('global-one'), makeSkill('mixed-bot', 'bot')],
    botSkills: [makeSkill('bot-one')],
    mcpServers: [],
  });
  assert.deepEqual(normalized.skills.map((s) => `${s.id}:${s.pool}`), ['global-one:global']);
  assert.deepEqual(normalized.botSkills?.map((s) => `${s.id}:${s.pool}`), ['mixed-bot:bot', 'bot-one:bot']);

  await withMemoryStorage(async () => {
    const { server, requests } = startDualPoolMockServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const store = createDaemonStore({
        initialBaseUrl: baseUrl,
        createEventSource: (u) => new NoopEventSource(u),
        createClient: (u) => createDaemonClient(u),
      });

      const caps = await store.loadCapabilities();
      assert.equal(caps.skills.length, 2);
      assert.equal(caps.botSkills?.length, 2);

      const disc = await store.loadDiscoveredSkills({ partnerId: 'deep-research' });
      const botDisc = disc.find((d) => d.source === 'bot-pool');
      assert.equal(botDisc?.pool, 'bot');

      await store.saveCapabilitySkill('create', {
        id: 'read-twitter',
        name: 'Read Twitter',
        description: 'Bot private reader',
        pool: 'bot',
        partnerId: 'deep-research',
      });
      assert.equal(store.getState().capabilities.botSkills?.some((s) => s.id === 'read-twitter'), true);
      assert.ok(store.getState().partnerDetailsById['deep-research']?.manifest.skills.includes('read-twitter'));

      await store.importDiscoveredSkill({
        id: 'prism-browser',
        sourceDir: '.agents/skills/prism-browser',
        pool: 'bot',
        partnerId: 'deep-research',
      });
      const importReq = requests.find((r) => r.method === 'POST' && r.path === '/api/capabilities/skills/import');
      assert.equal(importReq?.body.pool, 'bot');
      assert.equal(importReq?.body.partnerId, 'deep-research');

      await store.importLocalCapabilities({ skillIds: ['local-bot-skill'], mcpNames: [], pool: 'bot', partnerId: 'deep-research' });
      const localReq = requests.find((r) => r.method === 'POST' && r.path === '/api/capabilities/import-local');
      assert.equal(localReq?.body.pool, 'bot');
      assert.equal(localReq?.body.partnerId, 'deep-research');

      await store.removeCapabilitySkill('ego-browser', 'bot');
      assert.equal(store.getState().capabilities.botSkills?.some((s) => s.id === 'ego-browser'), false);
      assert.equal(store.getState().capabilities.skills.some((s) => s.id === 'ego-browser'), true);
      assert.ok(requests.some((r) => r.method === 'DELETE' && r.path === '/api/capabilities/skills/ego-browser?pool=bot'));
    } finally {
      server.close();
    }
  });
});

test('partnerSettingsModel merges Global & Bot pools preferring Bot pool on duplicate ID and syncs skillsText on toggle', () => {
  const merged = mergePartnerSkillPoolItems(
    [makeSkill('code-audit', 'global', 'Code Audit'), makeSkill('ego-browser', 'global', 'Global Ego')],
    [makeSkill('ego-browser', 'bot', 'Bot Ego'), makeSkill('read-twitter', 'bot', 'Read Twitter')],
    { 'read-twitter': { enabled: true, pinned: true }, 'custom-legacy': { enabled: true } },
  );

  assert.equal(merged.length, 4);
  const ego = merged.find((i) => i.id === 'ego-browser');
  assert.equal(ego?.pool, 'bot');
  assert.equal(ego?.name, 'Bot Ego');
  assert.equal(merged.find((i) => i.id === 'code-audit')?.pool, 'global');
  assert.equal(merged.find((i) => i.id === 'read-twitter')?.enabled, true);
  assert.equal(merged.find((i) => i.id === 'read-twitter')?.pinned, true);
  assert.equal(merged.find((i) => i.id === 'custom-legacy')?.pool, undefined);

  const baseDraft = {
    ...createBlankPartnerDraft('agy'),
    id: 'deep-research',
    name: 'Deep Research',
    skillsText: 'read-twitter, code-audit',
    skillGrants: { 'read-twitter': { enabled: true }, 'code-audit': { enabled: true } },
  };
  const offPatch = buildSkillGrantTogglePatch(baseDraft, 'read-twitter', false);
  const offDraft = { ...baseDraft, ...offPatch };
  assert.equal(offDraft.skillGrants['read-twitter']?.enabled, false);
  assert.equal(draftToUpsertPartnerInput(offDraft, 'edit').skills?.includes('read-twitter'), false);
  assert.equal(draftToUpsertPartnerInput(offDraft, 'edit').skills?.includes('code-audit'), true);

  const pinPatch = buildSkillPinTogglePatch(offDraft, 'read-twitter', true);
  const pinnedDraft = { ...offDraft, ...pinPatch };
  assert.deepEqual(pinnedDraft.skillGrants['read-twitter'], { enabled: true, pinned: true });
  assert.equal(draftToUpsertPartnerInput(pinnedDraft, 'edit').skills?.includes('read-twitter'), true);
});

test('capabilitiesModel & composerSkills merge Global and Bot Shared Pool cleanly without collisions', () => {
  assert.equal(formatSkillSourceBadge('bot-pool'), 'Bot 专用库');
  const items = buildAbstractCapabilities(
    {
      skills: [makeSkill('ego-browser', 'global', 'Global Ego')],
      botSkills: [makeSkill('ego-browser', 'bot', 'Bot Ego'), makeSkill('read-twitter', 'bot', 'Read Twitter')],
      mcpServers: [],
    },
    [{
      partnerId: 'deep-research',
      name: 'Deep Research',
      description: 'Bot',
      builtIn: false,
      defaultHarness: 'agy',
      modelTier: 'pro',
      allowedTools: [],
      skills: ['read-twitter'],
      mcpServers: [],
      runtimeEpochSha256: 'epoch-1',
      updatedAt: '2026-12-10T00:00:00Z',
    }],
    [
      {
        id: 'read-twitter',
        name: 'Read Twitter',
        description: 'Duplicate bot-pool discovery',
        source: 'bot-pool',
        sourceDir: 'bot-skills/read-twitter',
        skillMdPath: 'bot-skills/read-twitter/SKILL.md',
        disableModelInvocation: false,
        imported: true,
        pool: 'bot',
      },
      {
        id: 'gemini-plan',
        name: 'Gemini Plan',
        description: 'External gemini skill',
        source: 'gemini-native',
        sourceDir: '/skills/gemini-plan',
        skillMdPath: '/skills/gemini-plan/SKILL.md',
        disableModelInvocation: false,
        imported: false,
      },
    ],
  );

  const skillItems = items.filter((i) => i.kind === 'skill');
  assert.equal(skillItems.length, 4);
  assert.equal(skillItems.filter((i) => i.id === 'ego-browser').length, 2);
  assert.equal(skillItems.find((i) => i.pool === 'bot' && i.id === 'read-twitter')?.usedByPartnerNames[0], 'Deep Research');
  assert.equal(filterAbstractCapabilities(skillItems, { kind: 'skill', query: '专用库' }).length, 2);
});

test('PartnerCapabilitiesSubpage, PartnerGrantsSection, and Capabilities dialogs render dual-pool badges and selectors via SSR', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { PartnerCapabilitiesSubpage },
    { PartnerGrantsSection },
    { PartnerBotSkillImportDialog },
    { SkillEditorDialog, AbstractCapabilityCard },
    { ImportDiscoveredSkillDialog, ScanImportDialog },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/partners/PartnerCapabilitiesSubpage.tsx'),
    import('../src/features/partners/PartnerGrantsSection.tsx'),
    import('../src/features/partners/PartnerBotSkillImportDialog.tsx'),
    import('../src/features/settings/CapabilitiesHubForms.tsx'),
    import('../src/features/settings/CapabilitiesImportDialogs.tsx'),
  ]);

  await withMemoryStorage(async () => {
    const { server } = startDualPoolMockServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const prevUrl = daemonStore.getState().daemonBaseUrl;
    try {
      await daemonStore.setDaemonBaseUrl(`http://127.0.0.1:${port}`);
      await daemonStore.loadCapabilities();
      await daemonStore.loadDiscoveredSkills({ partnerId: 'deep-research' });

      const draft = {
        ...createBlankPartnerDraft('agy'),
        id: 'deep-research',
        name: 'Deep Research',
        skillGrants: { 'gemini-research-exporter': { enabled: true, pinned: true } },
      };

      const subpageHtml = renderToStaticMarkup(
        createElement(PartnerCapabilitiesSubpage, { draft, readOnly: false, onPatch: () => {} }),
      );
      assert.match(subpageHtml, /全局/);
      assert.match(subpageHtml, /Bot 专用库/);
      assert.match(subpageHtml, /导入 \/ 新增 Bot 技能/);
      assert.match(subpageHtml, /Bot Ego/);

      const grantsHtml = renderToStaticMarkup(
        createElement(PartnerGrantsSection, { draft, readOnly: false, onPatch: () => {} }),
      );
      assert.match(grantsHtml, /全局/);
      assert.match(grantsHtml, /Bot 专用库/);
      assert.match(grantsHtml, /导入 \/ 新增 Bot 技能/);

      const botImportHtml = renderToStaticMarkup(
        createElement(PartnerBotSkillImportDialog, {
          open: true,
          partnerId: 'deep-research',
          onClose: () => {},
          onBoundSkill: () => {},
        }),
      );
      assert.match(botImportHtml, /导入 \/ 新增 Bot 专用技能/);
      assert.match(botImportHtml, /@deep-research/);
      assert.match(botImportHtml, /导入并绑定/);
    } finally {
      daemonStore.disconnectSse();
      server.close();
      await daemonStore.setDaemonBaseUrl(prevUrl).catch(() => undefined);
      daemonStore.disconnectSse();
    }
  });

  const partners: RegisteredPartnerRecord[] = [{
    partnerId: 'deep-research',
    name: 'Deep Research',
    description: 'Research bot',
    builtIn: false,
    defaultHarness: 'agy',
    modelTier: 'pro',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'epoch-1',
    updatedAt: '2026-12-10T00:00:00Z',
  }];

  const skillDialogHtml = renderToStaticMarkup(
    createElement(SkillEditorDialog, {
      form: { mode: 'create', id: '', name: '', description: '', content: '', pool: 'bot', partnerId: 'deep-research' },
      partners,
      saving: false,
      onChange: () => {},
      onClose: () => {},
      onSubmit: () => {},
    }),
  );
  assert.match(skillDialogHtml, /全局 \(Global\)/);
  assert.match(skillDialogHtml, /Bot 专用库 \(bot-skills\)/);
  assert.match(skillDialogHtml, /绑定到指定 Bot/);
  assert.match(skillDialogHtml, />Deep Research<\/option>/);
  assert.equal(skillDialogHtml.includes('(@deep-research)'), false);

  const absItems = buildAbstractCapabilities(
    { skills: [makeSkill('code-audit', 'global')], botSkills: [makeSkill('read-twitter', 'bot')], mcpServers: [] },
    partners,
    [{
      id: 'prism-browser',
      name: 'Prism Browser',
      description: 'Discovered skill',
      source: 'workspace',
      sourceDir: '.agents/skills/prism-browser',
      skillMdPath: '.agents/skills/prism-browser/SKILL.md',
      disableModelInvocation: false,
      imported: false,
    }],
  );

  const globalCardHtml = renderToStaticMarkup(
    createElement(AbstractCapabilityCard, {
      item: absItems.find((i) => i.id === 'code-audit')!,
      onInspect: () => {},
      onEdit: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(globalCardHtml, /MBot/);
  assert.match(globalCardHtml, /全局/);

  const botCardHtml = renderToStaticMarkup(
    createElement(AbstractCapabilityCard, {
      item: absItems.find((i) => i.id === 'read-twitter')!,
      onInspect: () => {},
      onEdit: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(botCardHtml, /Bot 专用库/);

  const importDiscoveredHtml = renderToStaticMarkup(
    createElement(ImportDiscoveredSkillDialog, {
      target: absItems.find((i) => i.id === 'prism-browser')!,
      partners,
      busy: false,
      onClose: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(importDiscoveredHtml, /全局 \(Global\)/);
  assert.match(importDiscoveredHtml, /Bot 专用库 \(bot-skills\)/);

  const scanHtml = renderToStaticMarkup(
    createElement(ScanImportDialog, {
      preview: { scanned: { skills: [makeSkill('local-skill')], mcpServers: [] }, imported: { skills: [], mcpServers: [] } },
      partners,
      busy: false,
      onClose: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(scanHtml, /全局 \(Global\)/);
  assert.match(scanHtml, /Bot 专用库 \(bot-skills\)/);
});

test('owned Part C files obey <= 500L, D7 zero /Users/ paths, no backdrop-filter, and valid CSS tokens', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set<string>();
  for (const m of tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) definedTokens.add(m[1]!);

  const ownedFiles = [
    'src/api/daemonClientPhase7.ts',
    'src/store/daemonStoreCapabilities.ts',
    'src/store/daemonStorePhase7.ts',
    'src/features/partners/partnerSettingsModel.ts',
    'src/features/partners/PartnerBotSkillImportDialog.tsx',
    'src/features/partners/PartnerCapabilitiesSubpage.tsx',
    'src/features/partners/PartnerGrantsSection.tsx',
    'src/features/partners/partnerGrants.css',
    'src/features/settings/capabilitiesModel.ts',
    'src/features/settings/CapabilitiesImportDialogs.tsx',
    'src/features/settings/CapabilitiesHubForms.tsx',
    'src/features/settings/CapabilitiesHubSection.tsx',
    'src/features/settings/capabilities.css',
    'src/features/composer/composerSkills.ts',
    'src/features/composer/SlashCommandPalette.tsx',
  ];

  for (const rel of ownedFiles) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = content.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
    assert.equal(content.includes('/Users/'), false, `${rel} contains hardcoded /Users/ path`);
    assert.equal(/backdrop-filter\s*:\s*blur/i.test(content), false, `${rel} uses forbidden backdrop-filter: blur()`);
    if (rel.endsWith('.ts') || rel.endsWith('.tsx')) {
      const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node) => {
        if (ts.isFunctionDeclaration(node) && node.body) {
          const s = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const e = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(e - s + 1 <= 50, `${rel}:${s + 1} function exceeds 50 lines (${e - s + 1})`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  }

  const capCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/capabilities.css'), 'utf8');
  for (const m of capCss.matchAll(/var\((--[a-zA-Z0-9-]+)(?:,[^)]+)?\)/g)) {
    const token = m[1]!;
    if (token === '--accent-thinking') continue; // defined in tokens.css
    assert.ok(definedTokens.has(token), `capabilities.css references undefined CSS token ${token}`);
  }
});
