/**
 * Purpose: Unit, SSR, store-integration, CSS-token, and AST/line-budget tests for Track T182 Lane B (T182-EPHEMERAL).
 * Context: Verifies HeroComposer ephemeral toggle pill, useHeroComposerState ephemeral payload & reset, ConversationHeaderBar '临时' badge, and strict <=500L/CC<=10 budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t182-ephemeral-chat-creation.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, node:fs, node:http, node:module, node:net, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

class IdleEventSource {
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

function makePartners(): RegisteredPartnerRecord[] {
  return [
    {
      partnerId: 'default',
      name: 'MBot',
      description: 'Default partner',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'epoch-t182',
      model: null,
      defaultModel: null,
      defaultEffort: 'high',
      ultracode: false,
      defaultPermissionMode: 'default',
      useDefaultAgent: true,
      soulMarkdown: '',
      updatedAt: '2026-12-17T00:00:00.000Z',
    },
  ];
}

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  const id = overrides.id ?? 'conv-t182-1';
  return {
    id,
    kind: 'dm',
    title: '临时问答',
    replyMode: 'all',
    cwd: '/workspace/t182-demo',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (
      child !== node &&
      (ts.isFunctionDeclaration(child) || ts.isMethodDeclaration(child) || ts.isFunctionExpression(child) || ts.isArrowFunction(child))
    ) {
      return;
    }
    if (
      ts.isIfStatement(child) ||
      ts.isForStatement(child) ||
      ts.isForInStatement(child) ||
      ts.isForOfStatement(child) ||
      ts.isWhileStatement(child) ||
      ts.isDoStatement(child) ||
      ts.isCatchClause(child) ||
      ts.isConditionalExpression(child) ||
      (ts.isCaseClause(child) && child.statements.length > 0)
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(child)) {
      const op = child.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        cc += 1;
      }
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

describe('Track T182 Lane B: Ephemeral Chat Toggle & Header Badge', () => {
  it('exposes ephemeral state in useHeroComposerState and builds meta.ephemeral payload without disabling distillMode', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, heroMod] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/home/useHeroComposerState.ts'),
    ]);

    let initialEphemeral: boolean | null = null;
    let hasSetEphemeral = false;
    let hasToggleEphemeral = false;
    function HookProbe() {
      const ctrl = heroMod.useHeroComposerState();
      initialEphemeral = ctrl.ephemeral;
      hasSetEphemeral = typeof ctrl.setEphemeral === 'function';
      hasToggleEphemeral = typeof ctrl.toggleEphemeral === 'function';
      return createElement('span', { 'data-ephemeral': String(ctrl.ephemeral) }, String(ctrl.ephemeral));
    }

    const html = renderToStaticMarkup(createElement(HookProbe));
    assert.equal(initialEphemeral, false);
    assert.equal(hasSetEphemeral, true);
    assert.equal(hasToggleEphemeral, true);
    assert.equal(html.includes('data-ephemeral="false"'), true);

    const baseSelection = {
      engineOverride: null,
      selectedIds: ['default'],
      selectablePartners: makePartners(),
      defaultHarness: 'agy' as const,
      modelOverride: null,
      effortLevel: 'high' as const,
      ultracode: false,
      replyMode: 'lead' as const,
      permissionMode: 'default' as const,
    };

    const normalPayload = heroMod.buildHeroCreateAndSendPayload('常规提问', baseSelection, '/workspace/demo', []);
    assert.equal(normalPayload.meta, undefined);

    const ephemeralOnly = heroMod.buildHeroCreateAndSendPayload(
      '临时排查日志',
      { ...baseSelection, ephemeral: true },
      '/workspace/demo',
      [],
    );
    assert.deepEqual(ephemeralOnly.meta, { ephemeral: true });
    assert.equal('distillMode' in (ephemeralOnly.meta ?? {}), false);

    const mergedMetaPayload = heroMod.buildHeroCreateAndSendPayload(
      '隔离临时验证',
      { ...baseSelection, ephemeral: true },
      '/workspace/demo',
      [],
      { worktree: true, sourceBranch: 'main' },
    );
    assert.deepEqual(mergedMetaPayload.meta, { worktree: true, sourceBranch: 'main', ephemeral: true });
    assert.equal('distillMode' in (mergedMetaPayload.meta ?? {}), false);

    const hookSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/home/useHeroComposerState.ts'), 'utf8');
    assert.match(hookSrc, /setEphemeral\(false\)/, 'useHeroComposerState must reset ephemeral to false after submit');
  });

  it('forwards meta.ephemeral=true through daemonStore.createAndSend without overriding distillMode', async (t) => {
    const prevEventSource = globalThis.EventSource;
    (globalThis as unknown as { EventSource: typeof IdleEventSource }).EventSource = IdleEventSource;

    const capturedBodies: Array<Record<string, unknown>> = [];
    const createdConv = makeConversation({
      id: 'conv-t182-created',
      meta: { ephemeral: true, origin: 'human', distillMode: 'auto' },
    });

    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && pathname === '/api/conversations') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
          res.end(JSON.stringify({ ok: true, data: createdConv }));
        });
        return;
      }
      if (req.method === 'POST' && pathname === `/api/conversations/${createdConv.id}/messages`) {
        res.end(JSON.stringify({
          ok: true,
          data: {
            userMessage: {
              id: 'msg-t182-1',
              conversationId: createdConv.id,
              seq: 1,
              senderType: 'user',
              senderId: 'human',
              content: '一次性的临时提问',
              createdAt: '2026-12-17T00:00:00.000Z',
              clientMsgId: 'client-t182-1',
            },
            dispatches: [],
          },
        }));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/conversations') {
        res.end(JSON.stringify({ ok: true, data: [createdConv] }));
        return;
      }
      if (req.method === 'GET' && pathname.endsWith('/messages')) {
        res.end(JSON.stringify({ ok: true, data: { messages: [], hasMore: false, oldestRowId: null, newestRowId: null } }));
        return;
      }
      if (req.method === 'GET' && (pathname === '/api/health' || pathname === '/api/partners' || pathname === '/api/permissions/pending' || pathname.endsWith('/threads') || pathname.endsWith('/handoffs'))) {
        res.end(JSON.stringify({ ok: true, data: pathname === '/api/health' ? { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 } : [] }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const { daemonStore } = await import('../src/store/daemonStore.ts');
    const { buildHeroCreateAndSendPayload } = await import('../src/features/home/useHeroComposerState.ts');

    t.after(async () => {
      daemonStore.disconnectSse();
      (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = prevEventSource;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    daemonStore.setDaemonBaseUrl(`http://127.0.0.1:${port}`);
    const payload = buildHeroCreateAndSendPayload(
      '一次性的临时提问',
      {
        engineOverride: null,
        selectedIds: ['default'],
        selectablePartners: makePartners(),
        defaultHarness: 'agy',
        modelOverride: null,
        effortLevel: 'high',
        ultracode: false,
        replyMode: 'lead',
        permissionMode: 'default',
        ephemeral: true,
      },
      '/workspace/demo',
      [],
    );

    const created = await daemonStore.createAndSend(payload);
    assert.equal(capturedBodies.length, 1);
    assert.deepEqual(capturedBodies[0].meta, { ephemeral: true });
    assert.equal('distillMode' in capturedBodies[0], false);
    assert.equal(created.meta?.ephemeral, true);
    assert.equal(created.meta?.distillMode, 'auto');
  });

  it('renders HeroComposer ephemeral toggle pill with tooltip and active/inactive aria-pressed states', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, { HeroComposer }, { useHeroComposerState }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/home/HeroComposer.tsx'),
      import('../src/features/home/useHeroComposerState.ts'),
    ]);

    function HeroProbe({ ephemeral }: { ephemeral: boolean }) {
      const base = useHeroComposerState();
      return createElement(HeroComposer, {
        controller: { ...base, ephemeral },
      });
    }

    const inactiveHtml = renderToStaticMarkup(createElement(HeroProbe, { ephemeral: false }));
    assert.match(inactiveHtml, /data-testid="hero-ephemeral-toggle"/);
    assert.match(inactiveHtml, /aria-pressed="false"/);
    assert.match(inactiveHtml, /title="不计入记忆整理，仍享伴生与蒸馏"/);
    assert.match(inactiveHtml, /mbot-hero-pill--ephemeral/);
    assert.doesNotMatch(inactiveHtml, /mbot-hero-pill--ephemeral mbot-hero-pill--active/);
    assert.match(inactiveHtml, /临时会话/);

    const activeHtml = renderToStaticMarkup(createElement(HeroProbe, { ephemeral: true }));
    assert.match(activeHtml, /data-testid="hero-ephemeral-toggle"/);
    assert.match(activeHtml, /aria-pressed="true"/);
    assert.match(activeHtml, /mbot-hero-pill--ephemeral mbot-hero-pill--active/);
  });

  it('renders subtle 临时 badge in ConversationHeaderBar only when conversation.meta.ephemeral is true', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, { ConversationHeaderBar }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/chat/ConversationHeaderBar.tsx'),
    ]);

    const normalHtml = renderToStaticMarkup(
      createElement(ConversationHeaderBar, { conversation: makeConversation({ meta: { origin: 'human' } }) }),
    );
    assert.doesNotMatch(normalHtml, /data-testid="conversation-ephemeral-badge"/);
    assert.doesNotMatch(normalHtml, /mbot-header-ephemeral-badge/);

    const falseFlagHtml = renderToStaticMarkup(
      createElement(ConversationHeaderBar, { conversation: makeConversation({ meta: { ephemeral: false } }) }),
    );
    assert.doesNotMatch(falseFlagHtml, /data-testid="conversation-ephemeral-badge"/);

    const ephemeralHtml = renderToStaticMarkup(
      createElement(ConversationHeaderBar, { conversation: makeConversation({ meta: { ephemeral: true } }) }),
    );
    assert.match(ephemeralHtml, /data-testid="conversation-ephemeral-badge"/);
    assert.match(ephemeralHtml, /class="mbot-header-ephemeral-badge"/);
    assert.match(ephemeralHtml, /title="临时会话 · 不计入记忆整理，仍享伴生与蒸馏"/);
    assert.match(ephemeralHtml, />临时</);
  });

  it('enforces line-count guards, <=50L/function, CC <= 10, zero backdrop-filter, valid CSS tokens, and D7 hygiene', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    for (const [cssRel, expectedSelector] of [
      ['features/home/home.css', /\.mbot-hero-pill--ephemeral/],
      ['features/chat/chat.css', /\.mbot-header-ephemeral-badge/],
    ] as const) {
      const css = fs.readFileSync(path.join(WEB_UI_SRC, cssRel), 'utf8');
      const lines = css.split(/\r?\n/).length - (css.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= 500, `${cssRel} exceeded 500L (got ${lines})`);
      assert.doesNotMatch(css, /backdrop-filter/i, `${cssRel} must not use backdrop-filter`);
      assert.match(css, expectedSelector, `${cssRel} missing expected selector`);
      for (const match of css.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
        assert.equal(tokensCss.includes(`${match[1]}:`), true, `Undefined CSS token ${match[1]} in ${cssRel}`);
      }
    }

    const budgets: ReadonlyArray<readonly [string, number]> = [
      ['features/home/useHeroComposerState.ts', 495],
      ['features/home/HeroComposer.tsx', 500],
      ['features/chat/ConversationHeaderBar.tsx', 498],
    ];
    const forbiddenHome = `${path.sep}Users${path.sep}`;

    for (const [rel, maxLines] of budgets) {
      const abs = path.join(WEB_UI_SRC, rel);
      const src = fs.readFileSync(abs, 'utf8');
      const lines = src.split(/\r?\n/).length - (src.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (got ${lines})`);
      assert.equal(src.includes(forbiddenHome), false, `${rel} must not contain machine home paths`);

      const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, abs.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TypeScript enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden constructor parameter property in ${rel}`);
        }
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = end - start + 1;
          assert.ok(fnLines <= 50, `${rel}:${start + 1} function exceeded 50L (got ${fnLines})`);
          const cc = calcCyclomaticComplexity(node);
          assert.ok(cc <= 10, `${rel}:${start + 1} function exceeded CC 10 (got ${cc})`);
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
