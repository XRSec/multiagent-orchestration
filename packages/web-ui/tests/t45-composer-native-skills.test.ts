/**
 * Purpose: Unit, SSR, mock-HTTP store integration, and code-budget tests for Track T45 (Capabilities Hub multi-source skills + inline `/` skill palette).
 * Context: Executes directly under Node >= 22.18 type stripping with registerHooks for .tsx/.css SSR verification.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t45-composer-native-skills.test.ts`.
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
import { COMPOSER_SLASH_COMMANDS } from '../src/features/composer/composerModel.ts';
import {
  detectInlineSlashQuery,
  extractRequestedSkillsFromText,
  filterSlashPaletteEntries,
  formatSkillSourceBadge,
  mergeAvailableComposerSkills,
  replaceInlineSlashQuery,
} from '../src/features/composer/composerSkills.ts';
import { buildAbstractCapabilities } from '../src/features/settings/capabilitiesModel.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type {
  CapabilitiesSnapshot,
  CapabilitySkillRecord,
  ConversationRecord,
  DiscoveredSkillSummary,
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

function makeSkill(overrides: Partial<DiscoveredSkillSummary> & { id: string; source: DiscoveredSkillSummary['source'] }): DiscoveredSkillSummary {
  return {
    name: overrides.id,
    description: `${overrides.id} description`,
    sourceDir: `/skills/${overrides.id}`,
    skillMdPath: `/skills/${overrides.id}/SKILL.md`,
    disableModelInvocation: false,
    imported: overrides.source === 'mbot',
    ...overrides,
  };
}

const SAMPLE_SKILLS: DiscoveredSkillSummary[] = [
  makeSkill({ id: 'gemini-plan', name: 'Gemini Plan', description: '架构拆解方案', source: 'gemini-native' }),
  makeSkill({ id: 'repo-audit', name: 'Repo Audit', description: '检查项目目录与 lint', source: 'workspace' }),
  makeSkill({ id: 'code-audit', name: 'Code Audit', description: 'MBot 内置代码审计', source: 'mbot', imported: true }),
  makeSkill({ id: 'partner-style', name: 'Partner Style', description: '伙伴专属写作规范', source: 'partner' }),
];

test('detectInlineSlashQuery handles start-of-line and inline whitespace while rejecting paths and URLs', () => {
  assert.deepEqual(detectInlineSlashQuery('/', 1), { triggerIndex: 0, endIndex: 1, query: '', isStartOfInput: true });
  assert.deepEqual(detectInlineSlashQuery('/co', 3), { triggerIndex: 0, endIndex: 3, query: 'co', isStartOfInput: true });
  assert.deepEqual(detectInlineSlashQuery('请用 /ge', 6), { triggerIndex: 3, endIndex: 6, query: 'ge', isStartOfInput: false });
  assert.deepEqual(detectInlineSlashQuery('第一行\n/repo-a 看看', 11), { triggerIndex: 4, endIndex: 11, query: 'repo-a', isStartOfInput: false });
  assert.deepEqual(detectInlineSlashQuery('run /co please', 7), { triggerIndex: 4, endIndex: 7, query: 'co', isStartOfInput: false });

  assert.equal(detectInlineSlashQuery('src/app.ts', 10), null);
  assert.equal(detectInlineSlashQuery('packages/web-ui', 15), null);
  assert.equal(detectInlineSlashQuery('https://example.com/foo', 23), null);
  assert.equal(detectInlineSlashQuery('http://localhost:3000/api', 25), null);
  assert.equal(detectInlineSlashQuery('./foo', 5), null);
  assert.equal(detectInlineSlashQuery('../bar', 6), null);
  assert.equal(detectInlineSlashQuery('/etc/hosts', 10), null);
  assert.equal(detectInlineSlashQuery('/foo/bar', 4), null);
  assert.equal(detectInlineSlashQuery('/co extra', 9), null);
});

test('filterSlashPaletteEntries groups commands only at start-of-input and filters skills anywhere', () => {
  const startEntries = filterSlashPaletteEntries('co', true, COMPOSER_SLASH_COMMANDS, SAMPLE_SKILLS);
  assert.deepEqual(startEntries.commands.map((c) => c.id), ['compact']);
  assert.deepEqual(startEntries.skills.map((s) => s.id), ['code-audit']);
  assert.deepEqual(startEntries.flatItems.map((item) => item.kind), ['command', 'skill']);

  const inlineEntries = filterSlashPaletteEntries('co', false, COMPOSER_SLASH_COMMANDS, SAMPLE_SKILLS);
  assert.equal(inlineEntries.commands.length, 0);
  assert.deepEqual(inlineEntries.skills.map((s) => s.id), ['code-audit']);

  const descEntries = filterSlashPaletteEntries('写作规范', false, COMPOSER_SLASH_COMMANDS, SAMPLE_SKILLS);
  assert.deepEqual(descEntries.skills.map((s) => s.id), ['partner-style']);
});

test('replaceInlineSlashQuery preserves surrounding text and advances cursor after trailing space', () => {
  const inlineMatch = detectInlineSlashQuery('请使用 /ge 完成重构', 7)!;
  assert.deepEqual(replaceInlineSlashQuery('请使用 /ge 完成重构', inlineMatch, 'gemini-plan'), {
    nextText: '请使用 /gemini-plan 完成重构',
    nextCursorPos: 17,
  });

  const startMatch = detectInlineSlashQuery('/rep', 4)!;
  assert.deepEqual(replaceInlineSlashQuery('/rep', startMatch, 'repo-audit'), {
    nextText: '/repo-audit ',
    nextCursorPos: 12,
  });
});

test('extractRequestedSkillsFromText ignores fenced code blocks, inline backticks, URLs, and paths', () => {
  const available = ['gemini-plan', 'repo-audit', 'code-audit', 'partner-style'];
  const text = [
    '请先运行 /gemini-plan 并结合 /repo-audit 检查。',
    '不要触发 `/code-audit` 或 ``/partner-style``。',
    '```ts',
    'const cmd = "/code-audit";',
    '/partner-style',
    '```',
    '~~~md',
    '/code-audit',
    '~~~',
    '也忽略 src/gemini-plan 和 https://x.com/repo-audit 以及 /repo-audit/sub 与 /unknown-skill，重复 /gemini-plan。',
  ].join('\n');

  assert.deepEqual(extractRequestedSkillsFromText(text, available), ['gemini-plan', 'repo-audit']);

  const manyIds = Array.from({ length: 15 }, (_, idx) => `skill-${idx + 1}`);
  const manyPrompt = manyIds.map((id) => `/${id}`).join(' ');
  assert.equal(extractRequestedSkillsFromText(manyPrompt, manyIds).length, 12);
});

test('formatSkillSourceBadge and buildAbstractCapabilities merge multi-source skills cleanly', () => {
  assert.equal(formatSkillSourceBadge('gemini-native'), 'Gemini');
  assert.equal(formatSkillSourceBadge('workspace'), '项目');
  assert.equal(formatSkillSourceBadge('mbot'), 'MBot');
  assert.equal(formatSkillSourceBadge('partner'), '伙伴');

  const snapshot: CapabilitiesSnapshot = {
    skills: [{ id: 'code-audit', name: 'Code Audit', description: 'MBot local', contentSha256: 'abc', resourceFiles: [] }],
    mcpServers: [],
  };
  const partners: RegisteredPartnerRecord[] = [];
  const items = buildAbstractCapabilities(snapshot, partners, SAMPLE_SKILLS);
  const skillItems = items.filter((i) => i.kind === 'skill');
  assert.equal(skillItems.length, 4);

  const mbot = skillItems.find((i) => i.skillSource === 'mbot');
  const gemini = skillItems.find((i) => i.skillSource === 'gemini-native');
  const workspace = skillItems.find((i) => i.skillSource === 'workspace');
  const partner = skillItems.find((i) => i.skillSource === 'partner');
  assert.equal(mbot?.readOnly, false);
  assert.equal(mbot?.canImport, false);
  assert.equal(gemini?.sourceBadge, 'Gemini');
  assert.equal(gemini?.readOnly, true);
  assert.equal(gemini?.canImport, true);
  assert.equal(workspace?.sourceBadge, '项目');
  assert.equal(partner?.sourceBadge, '伙伴');

  const merged = mergeAvailableComposerSkills(
    [SAMPLE_SKILLS[0]!],
    snapshot.skills,
  );
  assert.deepEqual(merged.map((s) => `${s.id}:${s.source}`), ['gemini-plan:gemini-native', 'code-audit:mbot']);
});

test('SlashCommandPalette and AbstractCapabilityCard SSR render group labels, source badges, and import controls', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { SlashCommandPalette }, { AbstractCapabilityCard }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/SlashCommandPalette.tsx'),
    import('../src/features/settings/CapabilitiesHubForms.tsx'),
  ]);

  const groupedHtml = renderToStaticMarkup(
    createElement(SlashCommandPalette, {
      commands: COMPOSER_SLASH_COMMANDS.slice(0, 2),
      skills: SAMPLE_SKILLS,
      activeIndex: 0,
      onSelect: () => {},
      onSelectSkill: () => {},
      onHoverIndex: () => {},
    }),
  );
  assert.match(groupedHtml, /快捷指令/);
  assert.match(groupedHtml, /技能 Skill/);
  assert.match(groupedHtml, /\/gemini-plan/);
  assert.match(groupedHtml, /Gemini/);
  assert.match(groupedHtml, /项目/);
  assert.match(groupedHtml, /MBot/);
  assert.match(groupedHtml, /伙伴/);

  const skillsOnlyHtml = renderToStaticMarkup(
    createElement(SlashCommandPalette, {
      commands: [],
      skills: [SAMPLE_SKILLS[0]!],
      activeIndex: 0,
      onHoverIndex: () => {},
    }),
  );
  assert.equal(skillsOnlyHtml.includes('快捷指令'), false);
  assert.match(skillsOnlyHtml, /技能 Skill/);

  const items = buildAbstractCapabilities({ skills: [], mcpServers: [] }, [], [
    SAMPLE_SKILLS[0]!,
    makeSkill({ id: 'imported-repo', source: 'workspace', imported: true }),
  ]);
  const importableHtml = renderToStaticMarkup(
    createElement(AbstractCapabilityCard, {
      item: items[0]!,
      onInspect: () => {},
      onEdit: () => {},
      onDelete: () => {},
      onImportDiscoveredSkill: () => {},
    }),
  );
  assert.match(importableHtml, /Gemini/);
  assert.match(importableHtml, /只读/);
  assert.match(importableHtml, /导入到 MBot/);

  const importedHtml = renderToStaticMarkup(
    createElement(AbstractCapabilityCard, {
      item: items[1]!,
      onInspect: () => {},
      onEdit: () => {},
      onDelete: () => {},
      onImportDiscoveredSkill: () => {},
    }),
  );
  assert.match(importedHtml, /已导入/);
  assert.equal(importedHtml.includes('导入到 MBot'), false);
});

test('daemonStore loads discoveredSkills, imports discovered skill, and forwards requestedSkills on send/createAndSend', async () => {
  ensureTsxHooks();
  const { buildHeroCreateAndSendPayload } = await import('../src/features/home/useHeroComposerState.ts');
  const postedMessages: Array<Record<string, unknown>> = [];
  const discovered: DiscoveredSkillSummary[] = [makeSkill({ id: 'gemini-plan', source: 'gemini-native' })];
  const mbotSkills: CapabilitySkillRecord[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/capabilities') {
        res.end(JSON.stringify({ ok: true, data: { skills: mbotSkills, mcpServers: [] } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/capabilities/skills') {
        res.end(JSON.stringify({ ok: true, data: { items: discovered } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/capabilities/skills/import') {
        const imported: CapabilitySkillRecord = {
          id: String(body.id),
          name: String(body.id),
          description: 'imported skill',
          contentSha256: 'sha256',
          resourceFiles: ['SKILL.md'],
        };
        mbotSkills.push(imported);
        discovered[0] = { ...discovered[0]!, imported: true };
        res.end(JSON.stringify({ ok: true, data: { skill: imported } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/conversations') {
        const conv: ConversationRecord = {
          id: 'conv-t45',
          kind: 'dm',
          title: 'T45',
          replyMode: 'all',
          cwd: String(body.cwd ?? '/tmp/repo'),
          keepAlive: false,
          members: [{ conversationId: 'conv-t45', partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
        };
        res.end(JSON.stringify({ ok: true, data: conv }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/conversations/conv-t45')) {
        res.end(JSON.stringify({ ok: true, data: url.pathname.endsWith('/messages') ? { messages: [], hasMore: false } : [] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/conversations/conv-t45/messages') {
        postedMessages.push(body);
        res.end(JSON.stringify({
          ok: true,
          data: {
            userMessage: {
              rowId: 1, id: 'msg-1', streamSeq: 1, conversationId: 'conv-t45', threadId: null,
              senderKind: 'user', senderId: 'user', content: String(body.content), mentions: [], createdAt: '2026-12-08T00:00:00.000Z',
            },
            dispatches: [],
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: url.pathname } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const store = createDaemonStore({
      initialBaseUrl: `http://127.0.0.1:${port}`,
      createEventSource: (u) => new NoopEventSource(u),
    });

    const loaded = await store.loadDiscoveredSkills({ cwd: '/tmp/repo', partnerId: 'default' });
    assert.equal(loaded.length, 1);
    assert.equal(store.getState().discoveredSkills[0]?.id, 'gemini-plan');

    const imported = await store.importDiscoveredSkill({ id: 'gemini-plan', sourceDir: '/skills/gemini-plan', cwd: '/tmp/repo' });
    assert.equal(imported.id, 'gemini-plan');
    assert.equal(store.getState().capabilities.skills.length, 1);
    assert.equal(store.getState().discoveredSkills[0]?.imported, true);

    await store.sendMessage({ conversationId: 'conv-t45', content: 'run /gemini-plan', requestedSkills: ['gemini-plan'] });
    assert.deepEqual(postedMessages[0]?.requestedSkills, ['gemini-plan']);

    const heroPayload = buildHeroCreateAndSendPayload(
      '请执行 /gemini-plan',
      {
        engineOverride: null,
        selectedIds: ['default'],
        selectablePartners: [],
        defaultHarness: 'agy',
        modelOverride: null,
        effortLevel: 'high',
        ultracode: false,
        replyMode: 'all',
        permissionMode: 'default',
        availableSkillIds: ['gemini-plan'],
      },
      '/tmp/repo',
      [],
    );
    assert.deepEqual(heroPayload.requestedSkills, ['gemini-plan']);
    await store.createAndSend(heroPayload);
    assert.deepEqual(postedMessages[1]?.requestedSkills, ['gemini-plan']);
  } finally {
    server.close();
  }
});

test('T45 modified source files respect <= 500 lines and <= 50 lines per function', () => {
  const composerBarSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/composer/ComposerBar.tsx'), 'utf8');
  const heroSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/home/HeroComposer.tsx'), 'utf8');
  assert.match(composerBarSrc, /<ComposerRichEditor[\s\S]*skills=\{state\.availableSkills\}/);
  assert.match(heroSrc, /<ComposerRichEditor[\s\S]*skills=\{controller\.availableSkills\}/);

  const files = [
    'src/types/index.ts',
    'src/types/phase7.ts',
    'src/api/daemonClientPhase7.ts',
    'src/store/daemonState.ts',
    'src/store/daemonStore.ts',
    'src/store/daemonStorePhase4.ts',
    'src/store/daemonStorePhase7.ts',
    'src/features/settings/capabilitiesModel.ts',
    'src/features/settings/CapabilitiesHubSection.tsx',
    'src/features/settings/CapabilitiesHubForms.tsx',
    'src/features/settings/capabilities.css',
    'src/features/composer/composerSkills.ts',
    'src/features/composer/slashPalette.css',
    'src/features/composer/SlashCommandPalette.tsx',
    'src/features/composer/useSlashCommandController.ts',
    'src/features/composer/useComposerState.ts',
    'src/features/composer/useComposerEditActions.ts',
    'src/features/composer/ComposerBar.tsx',
    'src/features/composer/index.ts',
    'src/features/home/useHeroComposerState.ts',
    'src/features/home/HeroComposer.tsx',
  ];

  for (const rel of files) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);
    if (!rel.endsWith('.ts') && !rel.endsWith('.tsx')) continue;

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const len = end - start + 1;
        assert.ok(len <= 50, `${rel} function at line ${start + 1} has ${len} lines (> 50)`);
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }
});
