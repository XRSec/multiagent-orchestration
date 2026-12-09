/**
 * Purpose: Automated unit, SSR, HTTP client, CSS token, and budget verification for Track T68 Capabilities Hub Plugins UI.
 * Context: Verifies plugins.ts, pluginsClient.ts, CapabilitiesPluginsSection.tsx, capabilitiesPlugins.css, and CapabilitiesHubSection tab integration.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t68-plugins-hub-ui.test.ts`.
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
import { DaemonApiError } from '../src/api/daemonClient.ts';
import { fetchDiscoveredPlugins, importDiscoveredPlugin } from '../src/api/pluginsClient.ts';
import type {
  DiscoveredPluginSkill,
  DiscoveredPluginSummary,
  DiscoveredPluginsSnapshot,
  ImportPluginResult,
  RegisteredPartnerRecord,
} from '../src/types/index.ts';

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

function makeMockSkills(count: number, alreadyImported = false): DiscoveredPluginSkill[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `skill-${idx + 1}`,
    name: `Skill ${idx + 1}`,
    description: `Plugin skill ${idx + 1}`,
    sourceDir: `~/.claude/plugins/nowledge-mem/skills/skill-${idx + 1}`,
    alreadyImported,
  }));
}

function makeMockPartners(): RegisteredPartnerRecord[] {
  const base = {
    description: 'Test partner',
    defaultHarness: 'agy' as const,
    modelTier: 'flash' as const,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'abc',
    updatedAt: '2026-12-08T00:00:00Z',
  };
  return [
    { ...base, partnerId: 'lead-orchestrator', name: 'Lead Orchestrator' },
    { ...base, partnerId: 'default', name: 'Default Partner' },
    { ...base, partnerId: 'coder', name: 'Coder Partner' },
  ];
}

function makeMockSnapshot(): DiscoveredPluginsSnapshot {
  const plugins: DiscoveredPluginSummary[] = [
    {
      id: 'nowledge-mem',
      name: 'nowledge-mem',
      displayName: 'Nowledge Mem',
      source: 'claude-code',
      version: '1.4.0',
      description: 'Cross-session knowledge graph and memory MCP plugin.',
      enabledInHost: true,
      installPath: '~/.claude/plugins/nowledge-mem',
      skills: makeMockSkills(12, false),
      mcpServers: [{ name: 'nowledge-mem', type: 'stdio', urlOrCommand: 'npx nowledge-mem', alreadyImported: false }],
      rules: ['memory-protocol.md'],
      hooks: ['session-start.sh', 'session-end.sh', 'pre-compact.sh', 'user-prompt.sh'],
      importStatus: 'not_imported',
    },
    {
      id: 'superpowers',
      name: 'superpowers',
      displayName: 'Superpowers',
      source: 'antigravity',
      version: '2.1.0',
      description: 'Structured planning and verification workflows.',
      enabledInHost: true,
      installPath: '~/.gemini/config/plugins/superpowers',
      skills: makeMockSkills(3, true),
      mcpServers: [],
      rules: [],
      hooks: [],
      importStatus: 'imported',
    },
    {
      id: 'agent-browser',
      name: 'agent-browser',
      source: 'agents',
      description: 'Browser automation plugin with partial import state.',
      enabledInHost: false,
      installPath: '~/.agents/plugins/agent-browser',
      skills: makeMockSkills(1, true),
      mcpServers: [{ name: 'browser-mcp', type: 'http', urlOrCommand: 'http://127.0.0.1:9222/mcp', alreadyImported: false }],
      rules: [],
      hooks: [],
      importStatus: 'partial',
    },
    {
      id: 'rtk',
      name: 'rtk',
      source: 'claude-code',
      description: 'Host-only shell compaction hook plugin.',
      enabledInHost: true,
      installPath: '~/.claude/plugins/rtk',
      skills: [],
      mcpServers: [],
      rules: ['rtk-awareness.md'],
      hooks: ['rtk-rewrite.sh'],
      importStatus: 'not_imported',
    },
  ];
  return { plugins, scannedAt: '2026-12-08T20:00:00Z' };
}

describe('Track T68: Capabilities Hub Plugins Management UI', () => {
  it('renders plugin cards with source/status badges, inventory counts, partner grant defaults, and action labels', async () => {
    ensureTsxHooks();
    const { CapabilitiesPluginsSection } = await import('../src/features/settings/CapabilitiesPluginsSection.tsx');
    const html = renderToStaticMarkup(
      createElement(CapabilitiesPluginsSection, {
        initialSnapshot: makeMockSnapshot(),
        partners: makeMockPartners(),
      }),
    );

    assert.match(html, /data-testid="capabilities-plugins-section"/);
    assert.match(html, /重新扫描本机插件/);
    assert.match(html, /Nowledge Mem/);
    assert.match(html, /v1\.4\.0/);
    assert.match(html, /Antigravity/);
    assert.match(html, /Claude Code/);
    assert.match(html, /Agents/);
    assert.match(html, /未接入/);
    assert.match(html, /部分接入/);
    assert.match(html, /已接入/);
    assert.match(html, /12 个 Skills/);
    assert.match(html, /1 个 MCP/);
    assert.match(html, /1 条 Rules/);
    assert.match(html, /4 个 Hooks/);
    assert.match(html, /data-testid="plugin-import-btn-nowledge-mem"[^>]*>.*?一键接入 MBot/);
    assert.match(html, /data-testid="plugin-import-btn-superpowers"[^>]*>.*?同步更新/);
    assert.match(html, /disabled[^>]*data-testid="plugin-import-btn-rtk"[^>]*>仅宿主规则\/Hook/);
    assert.match(html, /aria-pressed="true"[^>]*data-testid="plugin-grant-partner-lead-orchestrator"/);
    assert.match(html, /aria-pressed="true"[^>]*data-testid="plugin-grant-partner-default"/);
    assert.match(html, /aria-pressed="false"[^>]*data-testid="plugin-grant-partner-coder"/);
  });

  it('renders empty state with scanned plugin paths when no local plugins exist', async () => {
    ensureTsxHooks();
    const { CapabilitiesPluginsSection } = await import('../src/features/settings/CapabilitiesPluginsSection.tsx');
    const html = renderToStaticMarkup(
      createElement(CapabilitiesPluginsSection, {
        initialSnapshot: { plugins: [], scannedAt: '2026-12-08T20:00:00Z' },
        partners: [],
      }),
    );
    assert.match(html, /data-testid="plugins-empty-state"/);
    assert.match(html, /~\/\.gemini\/config\/plugins/);
    assert.match(html, /~\/\.agents\/plugins/);
    assert.match(html, /~\/\.claude\/plugins/);
  });

  it('exposes the 插件 tab in CapabilitiesHubSection and mounts CapabilitiesPluginsSection when selected', async () => {
    ensureTsxHooks();
    const { CapabilitiesHubSection } = await import('../src/features/settings/CapabilitiesHubSection.tsx');
    const defaultHtml = renderToStaticMarkup(createElement(CapabilitiesHubSection));
    assert.match(defaultHtml, /role="tab"[^>]*>插件<\/button>/);

    const pluginsTabHtml = renderToStaticMarkup(createElement(CapabilitiesHubSection, { initialTab: 'plugins' }));
    assert.match(pluginsTabHtml, /data-testid="capabilities-plugins-section"/);
  });

  it('pluginsClient sends credentials include and parses envelopes and errors', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const snapshot = makeMockSnapshot();
    const mockFetch: typeof globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/api/capabilities/plugins')) {
        return new Response(JSON.stringify({ ok: true, data: snapshot }), { status: 200 });
      }
      const result: ImportPluginResult = {
        pluginId: 'nowledge-mem',
        source: 'claude-code',
        importedSkills: ['skill-1'],
        importedMcpServers: ['nowledge-mem'],
        skippedSkills: [],
        skippedMcpServers: [],
        grantedPartnerIds: ['lead-orchestrator'],
      };
      return new Response(JSON.stringify({ ok: true, data: result }), { status: 200 });
    }) as typeof globalThis.fetch;

    const fetched = await fetchDiscoveredPlugins('http://127.0.0.1:4310/', mockFetch);
    assert.equal(fetched.plugins.length, 4);
    assert.equal(calls[0]?.url, 'http://127.0.0.1:4310/api/capabilities/plugins');
    assert.equal(calls[0]?.init?.credentials, 'include');
    assert.equal(calls[0]?.init?.method, 'GET');

    const imported = await importDiscoveredPlugin(
      'http://127.0.0.1:4310',
      { pluginId: 'nowledge-mem', source: 'claude-code', includeSkills: true, includeMcp: true, grantToPartnerIds: ['lead-orchestrator'] },
      mockFetch,
    );
    assert.deepEqual(imported.grantedPartnerIds, ['lead-orchestrator']);
    assert.equal(calls[1]?.url, 'http://127.0.0.1:4310/api/capabilities/plugins/import');
    assert.equal(calls[1]?.init?.credentials, 'include');
    assert.equal(calls[1]?.init?.method, 'POST');
    assert.equal((calls[1]?.init?.headers as Record<string, string>)['X-MBot-Caller-Kind'], 'human');

    const errFetch: typeof globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: { code: 'PLUGIN_NOT_FOUND', message: 'Plugin missing' } }), { status: 404 })
    ) as typeof globalThis.fetch;
    await assert.rejects(
      () => fetchDiscoveredPlugins('http://127.0.0.1:4310', errFetch),
      (err: unknown) => err instanceof DaemonApiError && err.status === 404 && err.code === 'PLUGIN_NOT_FOUND',
    );
  });

  it('verifies CSS tokens exist in tokens.css and all touched source files meet line/function/hygiene budgets', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedTokens = new Set<string>();
    for (const m of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)) definedTokens.add(m[1]!);

    for (const cssRel of ['features/settings/capabilitiesPlugins.css', 'features/settings/capabilities.css']) {
      const css = fs.readFileSync(path.join(WEB_UI_SRC, cssRel), 'utf8');
      for (const m of css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
        assert.ok(definedTokens.has(m[1]!), `${cssRel} references undefined CSS token ${m[1]}`);
      }
    }

    const touchedFiles = [
      'src/types/plugins.ts',
      'src/types/index.ts',
      'src/api/pluginsClient.ts',
      'src/features/settings/CapabilitiesPluginsSection.tsx',
      'src/features/settings/capabilitiesPlugins.css',
      'src/features/settings/CapabilitiesHubSection.tsx',
      'src/features/settings/capabilitiesModel.ts',
    ];
    const machinePathPattern = new RegExp(`/${'Users'}/`);
    for (const rel of touchedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.equal(machinePathPattern.test(content), false, `${rel} must not contain machine-specific paths`);
      const lines = content.split('\n').length;
      assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);
      if (!rel.endsWith('.ts') && !rel.endsWith('.tsx')) continue;
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node) => {
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel} function at line ${start + 1} has ${end - start + 1} lines (> 50)`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
