/**
 * Purpose: Comprehensive unit, SSR, CSS token, AST budget, and cyclomatic complexity verification for Track T70.
 * Context: Tests Part A copy rename, Part B partnerEnvDiffModel + PartnerEnvironmentBar, and Part C HeroDeviceSelector + SettingsEnvSwitcher + cwd reset.
 * Exports/Usage: Run via `node --experimental-strip-types --test packages/web-ui/tests/t70-cross-env-partner-and-device-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import {
  buildPartnerResourceUpsertPayload,
  comparePartnerResources,
  fetchPartnerDetailFromEnvironment,
  formatShortFingerprint,
  resolvePartnerEnvironmentTargets,
  syncPartnerResourcesToEnvironment,
  type PartnerEnvironmentComparison,
} from '../src/features/partners/partnerEnvDiffModel.ts';
import {
  addServerProfile,
  LOCAL_SERVER_ID,
  serverProfilesStore,
  setActiveServerId,
} from '../src/store/serverProfilesStore.ts';
import type { PartnerDetailRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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

function makePartnerRecord(overrides?: Partial<RegisteredPartnerRecord>): RegisteredPartnerRecord {
  return {
    partnerId: 'architect',
    name: '架构师',
    description: 'System architect partner',
    defaultHarness: 'agy',
    modelTier: 'pro',
    allowedTools: ['read_file', 'run_command'],
    skills: ['design-review'],
    mcpServers: ['github'],
    runtimeEpochSha256: 'a1b2c3d4e5f67890',
    updatedAt: '2026-12-09T01:00:00.000Z',
    builtIn: false,
    readOnly: false,
    ...overrides,
  };
}

function makePartnerDetail(overrides?: Partial<PartnerDetailRecord>): PartnerDetailRecord {
  return {
    id: 'architect',
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'a1b2c3d4e5f67890',
    manifest: {
      id: 'architect',
      name: '架构师',
      description: 'System architect partner',
      modelTier: 'pro',
      nativeTools: ['read_file', 'run_command'],
      skills: ['design-review'],
      mcpServers: ['github'],
      tags: ['core'],
      delegatesTo: ['reviewer'],
      skillGrants: { 'design-review': { enabled: true, pinned: true } },
      defaultHarness: 'agy',
    },
    soulMarkdown: '# Architect\nLine 2\nLine 3',
    mcpConfig: {
      servers: {
        github: { type: 'http', url: 'https://mcp.example.com/github' },
      },
    },
    mountedSkills: [],
    ...overrides,
  };
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (node: ts.Node): void => {
    if (node !== fnNode && (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node))) {
      return;
    }
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isCatchClause(node)
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(node)) {
      const kind = node.operatorToken.kind;
      if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken) {
        cc += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

describe('T70 Part A: Copy rename in SidebarTopNav and App mobile topbar', () => {
  it('renders 新建对话 instead of 新建群组对话 in SidebarTopNav and preserves 新建群聊 in GroupChatsSection', async () => {
    ensureTsxHooks();
    const { SidebarTopNav } = await import('../src/features/sidebar/SidebarTopNav.tsx');
    const html = renderToStaticMarkup(
      createElement(SidebarTopNav, {
        activeNav: 'chat',
        activeConversationId: null,
        unimportedCount: 0,
        onNewCollaboration: () => undefined,
        onOpenImportModal: () => undefined,
        onSelectNav: () => undefined,
      }),
    );
    assert.match(html, /新建对话/);
    assert.doesNotMatch(html, /新建群组对话/);

    const appSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'App.tsx'), 'utf8');
    assert.match(appSrc, /aria-label=\{t\('app\.newConversationLabel'\)\}/);
    assert.equal(i18n.t('common:app.newConversationLabel'), '新建对话');
    assert.doesNotMatch(appSrc, /新建群组对话/);

    const groupSectionSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/GroupChatsSection.tsx'), 'utf8');
    assert.match(groupSectionSrc, /aria-label=\{t\('groupChats\.createGroup'\)\}/);
    assert.equal(i18n.t('sidebar:groupChats.createGroup'), '新建群聊');
  });
});

describe('T70 Part B Model: partnerEnvDiffModel diffing, fetch, and sync', () => {
  it('classifies identical, modified, missing_on_target, and unreachable accurately', () => {
    const source = makePartnerDetail();
    const identicalTarget = makePartnerDetail({
      runtimeEpochSha256: 'a1b2c3d4e5f67890',
      soulMarkdown: '# Architect\r\nLine 2\r\nLine 3',
      manifest: {
        ...source.manifest,
        nativeTools: ['run_command', 'read_file'],
      },
    });
    const identicalRes = comparePartnerResources(source, identicalTarget, {
      envId: 'srv_1',
      envName: 'Linux VPS',
      baseUrl: 'http://100.64.0.10:4310',
    });
    assert.equal(identicalRes.status, 'identical');
    assert.equal(identicalRes.sourceFingerprint, 'a1b2c3d4');
    assert.equal(identicalRes.targetFingerprint, 'a1b2c3d4');
    assert.ok(identicalRes.items.every((item) => item.status === 'same'));

    const modifiedTarget = makePartnerDetail({
      runtimeEpochSha256: 'ff00ee1122334455',
      soulMarkdown: '# Architect\nLine 2',
      manifest: {
        ...source.manifest,
        nativeTools: ['read_file'],
        skills: ['design-review', 'extra-skill'],
        mcpServers: ['github', 'linear'],
        delegatesTo: [],
      },
      mcpConfig: {
        servers: {
          github: { type: 'http', url: 'https://mcp.example.com/github-v2' },
          linear: { type: 'http', url: 'https://mcp.example.com/linear' },
        },
      },
    });
    const modifiedRes = comparePartnerResources(source, modifiedTarget, {
      envId: 'srv_1',
      envName: 'Linux VPS',
      baseUrl: 'http://100.64.0.10:4310',
    });
    assert.equal(modifiedRes.status, 'modified');
    assert.equal(modifiedRes.soulLineStats.delta, 1);
    assert.match(modifiedRes.items[0].summary, /\+1 行/);
    assert.equal(modifiedRes.items[1].status, 'changed');
    assert.match(modifiedRes.items[1].summary, /工具.*技能.*MCP.*委派/);
    assert.equal(modifiedRes.items[2].status, 'changed');
    assert.match(modifiedRes.items[2].summary, /目标多 1 项.*1 项配置变更/);

    const missingRes = comparePartnerResources(source, null, {
      envId: 'srv_2',
      envName: 'Mac Mini',
      baseUrl: 'http://100.64.0.11:4310',
    });
    assert.equal(missingRes.status, 'missing_on_target');
    assert.equal(missingRes.targetFingerprint, null);
    assert.ok(missingRes.items.every((item) => item.status === 'missing'));

    const unreachableRes = comparePartnerResources(source, null, {
      envId: 'srv_3',
      envName: 'Offline Host',
      baseUrl: 'http://100.64.0.12:4310',
      unreachableError: 'ECONNREFUSED',
    });
    assert.equal(unreachableRes.status, 'unreachable');
    assert.equal(unreachableRes.error, 'ECONNREFUSED');
    assert.equal(formatShortFingerprint(undefined), '--------');
  });

  it('builds upsert payloads, fetches 200/404/errors, and syncs POST/PUT with Bearer & human caller headers', async () => {
    const source = makePartnerDetail();
    const payload = buildPartnerResourceUpsertPayload(source);
    assert.equal(payload.id, 'architect');
    assert.equal(payload.soulMarkdown, source.soulMarkdown);
    assert.deepEqual(payload.nativeTools, ['read_file', 'run_command']);
    assert.deepEqual(payload.delegatesTo, ['reviewer']);
    assert.deepEqual(payload.skills, ['design-review']);

    const seenFetchHeaders: Array<string | null> = [];
    const okFetch = await fetchPartnerDetailFromEnvironment(
      'http://100.64.0.20:4310/',
      'architect',
      'Bearer secret-pw',
      async (url, init) => {
        assert.equal(String(url), 'http://100.64.0.20:4310/api/partners/architect/detail');
        seenFetchHeaders.push(new Headers(init?.headers).get('Authorization'));
        return new Response(JSON.stringify({ ok: true, data: source }), { status: 200 });
      },
    );
    assert.equal(okFetch.ok, true);
    assert.deepEqual(seenFetchHeaders, ['Bearer secret-pw']);

    const notFoundFetch = await fetchPartnerDetailFromEnvironment(
      'http://100.64.0.20:4310',
      'architect',
      null,
      async () => new Response(JSON.stringify({ ok: false }), { status: 404 }),
    );
    assert.deepEqual(notFoundFetch, { ok: false, notFound: true, error: '目标环境未部署该伙伴' });

    const netErrFetch = await fetchPartnerDetailFromEnvironment(
      'http://100.64.0.20:4310',
      'architect',
      null,
      async () => { throw new Error('network down'); },
    );
    assert.equal(netErrFetch.ok, false);
    if (!netErrFetch.ok) {
      assert.equal(netErrFetch.notFound, false);
      assert.match(netErrFetch.error, /network down/);
    }

    const syncCalls: Array<{ method: string; url: string; auth: string | null; caller: string | null }> = [];
    await syncPartnerResourcesToEnvironment(
      'http://100.64.0.20:4310/',
      source,
      false,
      'Bearer tok-create',
      async (url, init) => {
        const h = new Headers(init?.headers);
        syncCalls.push({ method: init?.method ?? '', url: String(url), auth: h.get('Authorization'), caller: h.get('X-MBot-Caller-Kind') });
        return new Response(JSON.stringify({ ok: true, data: source }), { status: 201 });
      },
    );
    await syncPartnerResourcesToEnvironment(
      'http://100.64.0.20:4310/',
      source,
      true,
      'Bearer tok-update',
      async (url, init) => {
        const h = new Headers(init?.headers);
        syncCalls.push({ method: init?.method ?? '', url: String(url), auth: h.get('Authorization'), caller: h.get('X-MBot-Caller-Kind') });
        return new Response(JSON.stringify({ ok: true, data: source }), { status: 200 });
      },
    );
    assert.deepEqual(syncCalls, [
      { method: 'POST', url: 'http://100.64.0.20:4310/api/partners', auth: 'Bearer tok-create', caller: 'human' },
      { method: 'PUT', url: 'http://100.64.0.20:4310/api/partners/architect', auth: 'Bearer tok-update', caller: 'human' },
    ]);

    const targets = resolvePartnerEnvironmentTargets(
      [{ id: 'srv_x', name: 'Box X', url: 'http://100.64.0.50:4310', password: 'pwx', createdAt: '2026-12-09', updatedAt: '2026-12-09' }],
      'http://127.0.0.1:4310/',
    );
    assert.equal(targets.length, 2);
    assert.equal(targets[0].id, LOCAL_SERVER_ID);
    assert.equal(targets[0].baseUrl, 'http://127.0.0.1:4310');
    assert.equal(targets[1].authHeader, 'Bearer pwx');
  });
});

describe('T70 Part B & C UI: SSR rendering, zero single-device clutter, and wiring', () => {
  it('returns empty markup when profiles.length === 0 across PartnerEnvironmentBar, HeroDeviceSelector, and SettingsEnvSwitcher', async (t) => {
    ensureTsxHooks();
    serverProfilesStore.reset();
    t.after(() => { serverProfilesStore.reset(); });

    const [
      { PartnerEnvironmentBar },
      { HeroDeviceSelector },
      { SettingsEnvSwitcher },
    ] = await Promise.all([
      import('../src/features/partners/PartnerEnvironmentBar.tsx'),
      import('../src/features/home/HeroDeviceSelector.tsx'),
      import('../src/features/settings/SettingsEnvSwitcher.tsx'),
    ]);

    const barHtml = renderToStaticMarkup(
      createElement(PartnerEnvironmentBar, {
        partner: makePartnerRecord(),
        detail: makePartnerDetail(),
        readOnly: false,
        onSaved: async () => undefined,
      }),
    );
    assert.equal(barHtml, '');
    assert.equal(renderToStaticMarkup(createElement(HeroDeviceSelector)), '');
    assert.equal(renderToStaticMarkup(createElement(SettingsEnvSwitcher)), '');
  });

  it('renders PartnerEnvironmentBar diff states, HeroDeviceSelector popover, and SettingsEnvSwitcher when profiles exist', async (t) => {
    ensureTsxHooks();
    serverProfilesStore.reset();
    t.after(() => { serverProfilesStore.reset(); });

    const [
      { PartnerEnvironmentBar },
      { HeroDeviceSelector },
      { SettingsEnvSwitcher },
    ] = await Promise.all([
      import('../src/features/partners/PartnerEnvironmentBar.tsx'),
      import('../src/features/home/HeroDeviceSelector.tsx'),
      import('../src/features/settings/SettingsEnvSwitcher.tsx'),
    ]);

    const profile = addServerProfile({ name: 'Ubuntu Lab', url: 'http://100.64.0.33:4310', password: 'pw' });
    const partner = makePartnerRecord();
    const detail = makePartnerDetail();

    // Same as active
    const sameHtml = renderToStaticMarkup(
      createElement(PartnerEnvironmentBar, { partner, detail, readOnly: false, onSaved: async () => undefined }),
    );
    assert.match(sameHtml, /data-testid="partner-env-bar"/);
    assert.match(sameHtml, /data-testid="partner-env-diff-card"/);
    assert.match(sameHtml, /当前运行环境 · 版本 a1b2c3d4/);

    // Identical target
    const identicalCmp = comparePartnerResources(detail, detail, { envId: profile.id, envName: profile.name, baseUrl: profile.url });
    const identicalHtml = renderToStaticMarkup(
      createElement(PartnerEnvironmentBar, {
        partner,
        detail,
        readOnly: false,
        onSaved: async () => undefined,
        initialTargetEnvId: profile.id,
        initialComparison: identicalCmp,
      }),
    );
    assert.match(identicalHtml, /资源完全一致/);
    assert.match(identicalHtml, /data-testid="partner-launch-in-env-btn"/);
    assert.doesNotMatch(identicalHtml, /data-testid="partner-push-env-btn"/);
    assert.doesNotMatch(identicalHtml, /data-testid="partner-pull-env-btn"/);

    // Modified target (writable vs readOnly)
    const modifiedTarget = makePartnerDetail({ runtimeEpochSha256: '112233445566', soulMarkdown: '# Different' });
    const modifiedCmp = comparePartnerResources(detail, modifiedTarget, { envId: profile.id, envName: profile.name, baseUrl: profile.url });
    const modifiedHtml = renderToStaticMarkup(
      createElement(PartnerEnvironmentBar, {
        partner,
        detail,
        readOnly: false,
        onSaved: async () => undefined,
        initialTargetEnvId: profile.id,
        initialComparison: modifiedCmp,
      }),
    );
    assert.match(modifiedHtml, /存在资源差异/);
    assert.match(modifiedHtml, /当前 a1b2c3d4 ↔ 目标 11223344/);
    assert.match(modifiedHtml, /data-testid="partner-push-env-btn"/);
    assert.match(modifiedHtml, /data-testid="partner-pull-env-btn"/);

    const modifiedReadOnlyHtml = renderToStaticMarkup(
      createElement(PartnerEnvironmentBar, {
        partner,
        detail,
        readOnly: true,
        onSaved: async () => undefined,
        initialTargetEnvId: profile.id,
        initialComparison: modifiedCmp,
      }),
    );
    assert.match(modifiedReadOnlyHtml, /data-testid="partner-push-env-btn"/);
    assert.doesNotMatch(modifiedReadOnlyHtml, /data-testid="partner-pull-env-btn"/);

    // Missing on target
    const missingCmp = comparePartnerResources(detail, null, { envId: profile.id, envName: profile.name, baseUrl: profile.url });
    const missingHtml = renderToStaticMarkup(
      createElement(PartnerEnvironmentBar, {
        partner,
        detail,
        readOnly: false,
        onSaved: async () => undefined,
        initialTargetEnvId: profile.id,
        initialComparison: missingCmp,
      }),
    );
    assert.match(missingHtml, /目标环境未部署/);
    assert.match(missingHtml, /data-testid="partner-push-env-btn"/);
    assert.match(missingHtml, /disabled=""[^>]*data-testid="partner-launch-in-env-btn"|data-testid="partner-launch-in-env-btn"[^>]*disabled=""/);

    // Unreachable target
    const unreachableCmp: PartnerEnvironmentComparison = comparePartnerResources(detail, null, {
      envId: profile.id,
      envName: profile.name,
      baseUrl: profile.url,
      unreachableError: 'Connection timeout',
    });
    const unreachableHtml = renderToStaticMarkup(
      createElement(PartnerEnvironmentBar, {
        partner,
        detail,
        readOnly: false,
        onSaved: async () => undefined,
        initialTargetEnvId: profile.id,
        initialComparison: unreachableCmp,
      }),
    );
    assert.match(unreachableHtml, /无法连接/);
    assert.match(unreachableHtml, /Connection timeout/);
    assert.match(unreachableHtml, /disabled=""[^>]*data-testid="partner-launch-in-env-btn"|data-testid="partner-launch-in-env-btn"[^>]*disabled=""/);
    assert.doesNotMatch(unreachableHtml, /data-testid="partner-push-env-btn"/);

    // HeroDeviceSelector (local active + open popover)
    const heroLocalHtml = renderToStaticMarkup(createElement(HeroDeviceSelector, { initialOpen: true }));
    assert.match(heroLocalHtml, /data-testid="hero-device-selector"/);
    assert.match(heroLocalHtml, /本机/);
    assert.match(heroLocalHtml, /本机内置 Server/);
    assert.match(heroLocalHtml, /Ubuntu Lab/);
    assert.match(heroLocalHtml, /http:\/\/100\.64\.0\.33:4310/);

    // Remote active state reflected in HeroDeviceSelector & SettingsEnvSwitcher
    setActiveServerId(profile.id);
    const heroRemoteHtml = renderToStaticMarkup(createElement(HeroDeviceSelector));
    assert.match(heroRemoteHtml, /Ubuntu Lab/);
    const settingsSwitcherHtml = renderToStaticMarkup(createElement(SettingsEnvSwitcher));
    assert.match(settingsSwitcherHtml, /data-testid="settings-env-switcher"/);
    assert.match(settingsSwitcherHtml, /本机内置 Server/);
    assert.match(settingsSwitcherHtml, /Ubuntu Lab/);
    assert.match(settingsSwitcherHtml, /aria-pressed="true"/);

    // Wiring checks in parent components & workspace cwd reset
    assert.match(fs.readFileSync(path.join(WEB_UI_SRC, 'features/partners/PartnerSettingsPanel.tsx'), 'utf8'), /<PartnerEnvironmentBar/);
    assert.match(fs.readFileSync(path.join(WEB_UI_SRC, 'features/home/HeroComposer.tsx'), 'utf8'), /<HeroDeviceSelector/);
    assert.match(fs.readFileSync(path.join(WEB_UI_SRC, 'features/settings/SettingsView.tsx'), 'utf8'), /<SettingsEnvSwitcher/);
    const heroStateSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/home/useHeroComposerState.ts'), 'utf8');
    assert.match(heroStateSrc, /setCustomized\(false\)/);
    assert.match(heroStateSrc, /\[daemonBaseUrl\]/);
  });
});

describe('T70 CSS tokens, <= 500L / <= 50L / CC <= 10 budgets, and D7 cleanliness', () => {
  it('validates all CSS custom properties in partnerEnvBar.css, homePopovers.css, and settings.css against tokens.css', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const relCss of ['features/partners/partnerEnvBar.css', 'features/home/homePopovers.css', 'features/settings/settings.css']) {
      const content = fs.readFileSync(path.join(WEB_UI_SRC, relCss), 'utf8');
      for (const match of content.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
        assert.ok(definedVars.has(match[1]), `Undefined CSS variable ${match[1]} in ${relCss}`);
      }
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${relCss}`);
      assert.ok(content.split('\n').length <= 500, `${relCss} exceeds 500 lines`);
    }
  });

  it('enforces <= 500L, <= 50L per function, CC <= 10, erasableSyntaxOnly, and D7 across all T70 owned TS/TSX files', () => {
    const ownedTsFiles = [
      'src/features/sidebar/SidebarTopNav.tsx',
      'src/App.tsx',
      'src/features/partners/PartnerEnvironmentBar.tsx',
      'src/features/partners/PartnerSettingsPanel.tsx',
      'src/features/home/HeroDeviceSelector.tsx',
      'src/features/home/HeroComposer.tsx',
      'src/features/home/useHeroComposerState.ts',
      'src/features/settings/SettingsEnvSwitcher.tsx',
      'src/features/settings/SettingsView.tsx',
    ];
    for (const rel of ownedTsFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${rel}`);
      const lines = content.split('\n').length;
      assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TypeScript enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden parameter property in ${rel}`);
        }
        if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel} function at line ${start + 1} has ${end - start + 1} lines (> 50)`);
          const cc = computeCyclomaticComplexity(node);
          assert.ok(cc <= 10, `${rel} function at line ${start + 1} has CC ${cc} (> 10)`);
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
