/**
 * Purpose: Unit, store, and SSR tests for Track T71 Part B group wake policy ('lead' default, '未指定时负责人接话', and '全员回复' removal).
 * Context: Executes directly under Node >= 22.18 type stripping using React SSR, mock daemon client, and TypeScript AST complexity checks.
 * Exports/Usage: Executed via `node --experimental-strip-types --test tests/t71-group-reply-mode-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type {
  ConversationRecord,
  CreateConversationInput,
  GroupReplyMode,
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

class IdleEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

function makePartners(): RegisteredPartnerRecord[] {
  const base = {
    description: 'Partner',
    modelTier: 'flash' as const,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-09T02:00:00Z',
  };
  return [
    { ...base, partnerId: 'lead-arch', name: '架构负责人', defaultHarness: 'agy' },
    { ...base, partnerId: 'coder', name: '研发专家', defaultHarness: 'claude-code' },
  ];
}

function makeGroupConversation(replyMode: GroupReplyMode): ConversationRecord {
  const id = `conv-t71-${replyMode}`;
  return {
    id,
    kind: 'group',
    title: 'T71 群聊唤醒测试',
    replyMode,
    cwd: '/repo/t71',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'lead-arch', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'coder', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-09T02:00:00Z',
    updatedAt: '2026-12-09T02:00:00Z',
  };
}

function assertButtonPressed(html: string, mode: 'lead' | 'mentioned', expected: boolean): void {
  const match = html.match(new RegExp(`<button[^>]*data-reply-mode="${mode}"[^>]*>`));
  assert.ok(match, `Expected button with data-reply-mode="${mode}"`);
  assert.equal(match[0].includes(`aria-pressed="${expected}"`), true);
}

test('GroupSettingsDrawer renders 未指定时负责人接话, removes 全员回复, and normalizes legacy all to lead', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupSettingsDrawer }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupSettingsDrawer.tsx'),
  ]);

  const partners = makePartners();
  const leadHint = '未通过 @ 指定伙伴时，自动由群聊负责人接话；显式 @ 伙伴时仅唤醒被点名成员。';
  const mentionedHint = '仅在消息中通过 @伙伴 显式点名时才唤醒对应成员回复，未点名时全员静默。';

  for (const mode of ['lead', 'all'] as const) {
    const html = renderToStaticMarkup(
      createElement(GroupSettingsDrawer, {
        open: true,
        docked: true,
        conversation: makeGroupConversation(mode),
        partners,
        onClose: () => undefined,
      }),
    );
    assert.equal(html.includes('未指定时负责人接话'), true);
    assert.equal(html.includes('仅 @ 点名回复'), true);
    assert.equal(html.includes('全员回复'), false);
    assert.equal(html.includes('2 位成员 · 未指定时负责人接话'), true);
    assert.equal(html.includes(leadHint), true);
  }

  const mentionedHtml = renderToStaticMarkup(
    createElement(GroupSettingsDrawer, {
      open: true,
      docked: true,
      conversation: makeGroupConversation('mentioned'),
      partners,
      onClose: () => undefined,
    }),
  );
  assert.equal(mentionedHtml.includes('全员回复'), false);
  assert.equal(mentionedHtml.includes('2 位成员 · 仅 @ 点名回复'), true);
  assert.equal(mentionedHtml.includes(mentionedHint), true);
});

test('ModelSelectorPartnerPage renders lead/mentioned toggles, removes 全员回复, and defaults omitted or legacy all to lead', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { ModelSelectorPartnerPage }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/model-selector/ModelSelectorPartnerPage.tsx'),
  ]);

  const basePicker = {
    partners: [
      { id: 'default', name: 'MBot', isDefault: true },
      { id: 'coder', name: '研发专家' },
    ],
    selectedId: 'default',
    onSelectPartner: () => undefined,
    mode: 'group' as const,
    selectedIds: ['default', 'coder'],
    onModeChange: () => undefined,
    onTogglePartner: () => undefined,
    onReplyModeChange: () => undefined,
  };

  for (const replyMode of [undefined, 'lead' as const, 'all' as const]) {
    const html = renderToStaticMarkup(
      createElement(ModelSelectorPartnerPage, {
        partnerPicker: replyMode ? { ...basePicker, replyMode } : basePicker,
        onBackToModels: () => undefined,
      }),
    );
    assert.equal(html.includes('data-model-partner-page'), true);
    assert.equal(html.includes('data-partner-mode="solo"'), true);
    assert.equal(html.includes('data-partner-mode="group"'), true);
    assert.equal(html.includes('data-partner-reply-bar'), true);
    assert.equal(html.includes('负责人接话'), true);
    assert.equal(html.includes('title="未指定时负责人接话"'), true);
    assert.equal(html.includes('aria-label="未指定时负责人接话"'), true);
    assert.equal(html.includes('仅 @ 点名'), true);
    assert.equal(html.includes('title="仅 @ 点名回复"'), true);
    assert.equal(html.includes('aria-label="仅 @ 点名回复"'), true);
    assert.equal(html.includes('全员回复'), false);
    assert.equal(html.includes('@提及回复'), false);
    assertButtonPressed(html, 'lead', true);
    assertButtonPressed(html, 'mentioned', false);
  }

  const mentionedHtml = renderToStaticMarkup(
    createElement(ModelSelectorPartnerPage, {
      partnerPicker: { ...basePicker, replyMode: 'mentioned' },
      onBackToModels: () => undefined,
    }),
  );
  assert.equal(mentionedHtml.includes('全员回复'), false);
  assertButtonPressed(mentionedHtml, 'lead', false);
  assertButtonPressed(mentionedHtml, 'mentioned', true);
});

test('useHeroComposerState defaults replyMode to lead and buildHeroCreateAndSendPayload preserves group vs dm contract', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, heroMod] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/home/useHeroComposerState.ts'),
  ]);

  let initialReplyMode: GroupReplyMode | null = null;
  function Probe() {
    const state = heroMod.useHeroComposerState();
    initialReplyMode = state.selection.replyMode;
    return createElement('span', { 'data-reply-mode': state.selection.replyMode }, state.selection.replyMode);
  }

  const probeHtml = renderToStaticMarkup(createElement(Probe));
  assert.equal(initialReplyMode, 'lead');
  assert.equal(probeHtml.includes('data-reply-mode="lead"'), true);

  const heroSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/home/useHeroComposerState.ts'), 'utf8');
  assert.match(heroSrc, /useState<GroupReplyMode>\('lead'\)/);
  assert.match(heroSrc, /selection\.setReplyMode\('lead'\)/);

  const partners = makePartners();
  const groupPayload = heroMod.buildHeroCreateAndSendPayload(
    '请协作评审架构',
    {
      engineOverride: null,
      selectedIds: ['lead-arch', 'coder'],
      selectablePartners: partners,
      defaultHarness: 'agy',
      modelOverride: null,
      effortLevel: 'high',
      ultracode: false,
      replyMode: initialReplyMode ?? 'lead',
      permissionMode: 'default',
    },
    '/repo/t71',
    [],
  );
  assert.equal(groupPayload.kind, 'group');
  assert.equal(groupPayload.replyMode, 'lead');

  const dmPayload = heroMod.buildHeroCreateAndSendPayload(
    '单聊测试',
    {
      engineOverride: null,
      selectedIds: ['lead-arch'],
      selectablePartners: partners,
      defaultHarness: 'agy',
      modelOverride: null,
      effortLevel: 'high',
      ultracode: false,
      replyMode: initialReplyMode ?? 'lead',
      permissionMode: 'default',
    },
    '/repo/t71',
    [],
  );
  assert.equal(dmPayload.kind, 'dm');
  assert.equal(dmPayload.replyMode, 'all');
});

test('daemonStorePhase4 createAndSend defaults multi-member groups to lead while single-member DM stays all', async () => {
  const capturedInputs: CreateConversationInput[] = [];
  const createdList: ConversationRecord[] = [];
  const client = {
    listConversations: async () => [...createdList],
    listThreads: async () => [],
    listMessages: async () => [],
    listTaskHandoffs: async () => [],
    createConversation: async (input: CreateConversationInput): Promise<ConversationRecord> => {
      capturedInputs.push(input);
      const created: ConversationRecord = {
        id: `conv-${capturedInputs.length}`,
        kind: input.kind,
        title: input.title,
        replyMode: input.replyMode ?? 'lead',
        cwd: input.cwd,
        keepAlive: true,
        members: input.members.map((m, idx) => ({
          conversationId: `conv-${capturedInputs.length}`,
          partnerId: m.partnerId,
          harness: m.harness ?? 'agy',
          role: m.role ?? (idx === 0 ? 'lead' : 'specialist'),
          position: idx,
          lastSeenSeq: 0,
        })),
        createdAt: '2026-12-09T02:00:00Z',
        updatedAt: '2026-12-09T02:00:00Z',
      };
      createdList.unshift(created);
      return created;
    },
    postMessage: async (input: { conversationId: string; content: string }) => ({
      userMessage: {
        rowId: 1,
        id: 'm-1',
        streamSeq: 1,
        conversationId: input.conversationId,
        threadId: null,
        senderKind: 'user' as const,
        senderId: 'user',
        content: input.content,
        mentions: [],
        createdAt: '2026-12-09T02:00:00Z',
      },
      dispatches: [],
    }),
  } as unknown as DaemonApiClient;

  const store = createDaemonStore({ createClient: () => client, createEventSource: (u) => new IdleEventSource(u) });
  const groupConv = await store.createAndSend({
    content: '多人协作任务',
    cwd: '/repo/t71',
    kind: 'group',
    members: [
      { partnerId: 'lead-arch', role: 'lead' },
      { partnerId: 'coder', role: 'specialist' },
    ],
  });
  assert.equal(capturedInputs[0]?.replyMode, 'lead');
  assert.equal(groupConv.replyMode, 'lead');

  const dmConv = await store.createAndSend({
    content: '单聊任务',
    cwd: '/repo/t71',
    kind: 'dm',
    members: [{ partnerId: 'lead-arch', role: 'lead' }],
  });
  assert.equal(capturedInputs[1]?.replyMode, 'all');
  assert.equal(dmConv.replyMode, 'all');
});

function countLines(text: string): number {
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
      ts.isCatchClause(n) || ts.isCaseClause(n)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

test('T71 owned non-test files satisfy <= 500 lines, <= 50L per function, CC <= 10, and zero machine-specific paths', () => {
  const ownedFiles = [
    'src/features/home/useHeroComposerState.ts',
    'src/store/daemonStorePhase4.ts',
    'src/features/chat/GroupSettingsDrawer.tsx',
    'src/features/model-selector/modelSelectorPartner.ts',
    'src/features/model-selector/ModelSelectorPartnerPage.tsx',
  ];
  const forbiddenHomePrefix = `${path.sep}Users${path.sep}`;

  for (const rel of ownedFiles) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lines = countLines(src);
    assert.ok(lines <= 500, `${rel} must be <= 500 lines (got ${lines})`);
    assert.equal(src.includes(forbiddenHomePrefix), false, `${rel} must not contain machine-specific path`);

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkFn = (n: ts.Node): void => {
      if (ts.isFunctionDeclaration(n) && n.body) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
        const fnLines = end - start + 1;
        const fnName = n.name?.text ?? '<anonymous>';
        assert.ok(fnLines <= 50, `${rel}:${fnName} must be <= 50 lines (got ${fnLines})`);
        const cc = calcCyclomaticComplexity(n);
        assert.ok(cc <= 10, `${rel}:${fnName} must have CC <= 10 (got ${cc})`);
      }
      ts.forEachChild(n, checkFn);
    };
    ts.forEachChild(sf, checkFn);
  }
});
