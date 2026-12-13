/**
 * Purpose: Unit, SSR, CSS/AST budget, and HTTP route integration tests for Track T121.
 * Context: Verifies 24-tick ChatOutlineRail downsampling, F6/Shift+F6 landmark focus cycling, and safe rewind conflict preview/undo UI.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t121-outline-rail-f6-and-rewind-guard-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, typescript, react, react-dom/server, node:sqlite, git CLI.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { ChatMessageRecord, RewindCommitResult } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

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

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'mbot-t121-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeChatMsg(id: string, senderKind: 'user' | 'partner' | 'system', content: string, rowId: number, meta?: Record<string, unknown>): ChatMessageRecord {
  return {
    rowId, id, streamSeq: rowId, conversationId: 'conv-t121', threadId: null,
    senderKind, senderId: senderKind === 'user' ? 'user' : senderKind === 'system' ? 'system' : 'lead',
    content, mentions: [], createdAt: '2026-12-12T10:00:00.000Z', ...(meta ? { meta } : {}),
  };
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const isFn = (n: ts.Node) => ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);
  const visit = (child: ts.Node): void => {
    if (child !== fnNode && isFn(child)) return;
    if (
      ts.isIfStatement(child) || ts.isConditionalExpression(child) || ts.isForStatement(child) ||
      ts.isForInStatement(child) || ts.isForOfStatement(child) || ts.isWhileStatement(child) ||
      ts.isDoStatement(child) || ts.isCaseClause(child) || ts.isCatchClause(child)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(child) &&
      (child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

describe('T121 Pillar 1: 24-Tick ChatOutlineRail', () => {
  it('buildOutlineTicks handles empty/short chats, caps long chats at <=24, and preserves first, latest, and epoch markers', async () => {
    ensureTsxHooks();
    const { buildOutlineTicks, resolveTickIndexFromPointer } = await import('../src/features/chat/ChatOutlineRail.tsx');

    assert.deepEqual(buildOutlineTicks([]), []);
    assert.deepEqual(buildOutlineTicks([{ id: 'u1', kind: 'user', label: 'hello' }], 0), []);

    const shortChat = [
      makeChatMsg('u1', 'user', 'Turn one', 1),
      makeChatMsg('p1', 'partner', 'Reply one', 2),
      makeChatMsg('s1', 'system', 'Normal notice', 3),
      makeChatMsg('u2', 'user', 'Turn two', 4),
      makeChatMsg('e1', 'system', 'Epoch #2', 5, { kind: 'epoch_rollover', epochNo: 2 }),
      makeChatMsg('u3', 'user', 'Turn three', 6),
    ];
    const shortTicks = buildOutlineTicks(shortChat, 24);
    assert.deepEqual(shortTicks.map((t) => t.id), ['u1', 'u2', 'e1', 'u3']);
    assert.equal(shortTicks[2]?.kind, 'epoch');

    const longItems = Array.from({ length: 80 }, (_, idx) => {
      const n = idx + 1;
      const items = [makeChatMsg(`u-${n}`, 'user', `Prompt number ${n}   with extra   spaces`, n * 2 - 1)];
      items.push(makeChatMsg(`p-${n}`, 'partner', `Answer ${n}`, n * 2));
      if (n === 14 || n === 57) {
        items.push(makeChatMsg(`epoch-${n}`, 'system', `Epoch rollover after ${n}`, n * 2 + 1000, { kind: 'epoch_rollover' }));
      }
      return items;
    }).flat();

    const capped = buildOutlineTicks(longItems, 24);
    assert.equal(capped.length, 24);
    assert.equal(capped[0]?.id, 'u-1');
    assert.equal(capped[capped.length - 1]?.id, 'u-80');
    assert.ok(capped.some((t) => t.id === 'epoch-14' && t.kind === 'epoch'));
    assert.ok(capped.some((t) => t.id === 'epoch-57' && t.kind === 'epoch'));
    for (let i = 1; i < capped.length; i += 1) {
      assert.ok(capped[i].index > capped[i - 1].index);
    }

    const manyEpochs = Array.from({ length: 30 }, (_, i) => ({ id: `ep-${i}`, kind: 'epoch' as const, label: `Epoch ${i}` }));
    const epochCapped = buildOutlineTicks(manyEpochs, 24);
    assert.equal(epochCapped.length, 24);
    assert.equal(epochCapped[0]?.id, 'ep-0');
    assert.equal(epochCapped[epochCapped.length - 1]?.id, 'ep-29');

    assert.equal(resolveTickIndexFromPointer(100, 100, 200, 24), 0);
    assert.equal(resolveTickIndexFromPointer(300, 100, 200, 24), 23);
    assert.equal(resolveTickIndexFromPointer(200, 100, 200, 24), 12);
  });

  it('renders ChatOutlineRail only when >=4 user turns exist', async () => {
    ensureTsxHooks();
    const { ChatOutlineRail } = await import('../src/features/chat/ChatOutlineRail.tsx');

    const threeTurns = [1, 2, 3].map((n) => makeChatMsg(`u-${n}`, 'user', `Turn ${n}`, n));
    const hiddenHtml = renderToStaticMarkup(React.createElement(ChatOutlineRail, { conversationId: 'c1', messages: threeTurns }));
    assert.equal(hiddenHtml, '');

    const fiveTurns = [1, 2, 3, 4, 5].map((n) => makeChatMsg(`u-${n}`, 'user', `Turn ${n}`, n));
    fiveTurns.splice(3, 0, makeChatMsg('ep-1', 'system', 'Epoch #2', 99, { kind: 'epoch_rollover' }));
    const visibleHtml = renderToStaticMarkup(React.createElement(ChatOutlineRail, { conversationId: 'c1', messages: fiveTurns }));
    assert.match(visibleHtml, /data-testid="chat-outline-rail"/);
    assert.match(visibleHtml, /data-tick-kind="epoch"/);
    assert.match(visibleHtml, /data-message-id="u-5"/);
  });
});

describe('T121 Pillar 2: F6 / Shift+F6 Landmark Focus Cycling', () => {
  it('resolveNextLandmarkTarget cycles forward/reverse, wraps around, and skips hidden/detached landmarks', async () => {
    const { resolveNextLandmarkTarget } = await import('../src/features/chat/landmarkFocusCycle.ts');

    const childInMain = { id: 'composer-input' };
    const sidebar = { id: 'sidebar', isConnected: true, contains: () => false };
    const hiddenRight = { id: 'hidden-right', isConnected: true, getAttribute: (k: string) => (k === 'aria-hidden' ? 'true' : null) };
    const detached = { id: 'detached', isConnected: false };
    const displayNone = { id: 'none', isConnected: true, style: { display: 'none' } };
    const mainChat = { id: 'main', isConnected: true, contains: (n: unknown) => n === childInMain };
    const rightSidebar = { id: 'right', isConnected: true, contains: () => false };

    const landmarks = [sidebar, hiddenRight, mainChat, detached, displayNone, rightSidebar];

    assert.equal(resolveNextLandmarkTarget(landmarks, null, false)?.id, 'sidebar');
    assert.equal(resolveNextLandmarkTarget(landmarks, null, true)?.id, 'right');
    assert.equal(resolveNextLandmarkTarget(landmarks, sidebar, false)?.id, 'main');
    assert.equal(resolveNextLandmarkTarget(landmarks, childInMain, false)?.id, 'right');
    assert.equal(resolveNextLandmarkTarget(landmarks, rightSidebar, false)?.id, 'sidebar');
    assert.equal(resolveNextLandmarkTarget(landmarks, sidebar, true)?.id, 'right');
    assert.equal(resolveNextLandmarkTarget(landmarks, childInMain, true)?.id, 'sidebar');
    assert.equal(resolveNextLandmarkTarget([hiddenRight, detached, displayNone], null, false), null);
  });

  it('installLandmarkFocusCycle handles F6/Shift+F6, blocks on open modal, and cleans up on unmount', async () => {
    const { installLandmarkFocusCycle } = await import('../src/features/chat/landmarkFocusCycle.ts');

    const focused: string[] = [];
    const makeLandmarkEl = (id: string, focusChild?: { focus: () => void; isConnected?: boolean }) => ({
      id,
      isConnected: true,
      tabIndex: -1,
      classList: { contains: () => false },
      matches: () => false,
      hasAttribute: () => true,
      setAttribute: () => undefined,
      getAttribute: () => null,
      contains: () => false,
      querySelector: () => focusChild ?? null,
      querySelectorAll: () => (focusChild ? [focusChild] : []),
      focus: () => focused.push(id),
    });

    const sidebar = makeLandmarkEl('sidebar');
    const main = makeLandmarkEl('main');
    const right = makeLandmarkEl('right');
    let modalOpen = false;
    const listeners = new Map<string, (ev: unknown) => void>();

    const mockDoc = {
      activeElement: sidebar,
      querySelector: (selector: string) => {
        if (selector.includes('mbot-modal-scrim')) return modalOpen ? {} : null;
        if (selector === '.mbot-shell__sidebar') return sidebar;
        if (selector === '.mbot-shell__center') return main;
        if (selector.includes('workspace-hub-pane')) return right;
        return null;
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    } as unknown as Document;

    const cleanup = installLandmarkFocusCycle(mockDoc);
    const handler = listeners.get('keydown');
    assert.ok(handler);

    let prevented = 0;
    handler({ key: 'F6', shiftKey: false, defaultPrevented: false, isComposing: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => { prevented += 1; } });
    assert.deepEqual(focused, ['main']);
    assert.equal(prevented, 1);

    handler({ key: 'F6', shiftKey: true, defaultPrevented: false, isComposing: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => { prevented += 1; } });
    assert.deepEqual(focused, ['main', 'right']);
    assert.equal(prevented, 2);

    modalOpen = true;
    handler({ key: 'F6', shiftKey: false, defaultPrevented: false, isComposing: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => { prevented += 1; } });
    assert.deepEqual(focused, ['main', 'right']);
    assert.equal(prevented, 2);

    cleanup();
    assert.equal(listeners.has('keydown'), false);
  });
});

describe('T121 Pillar 3: Safe Rewind Conflict Preview, Guard Opt-In & Pre-Restore Undo UI', () => {
  it('renders untracked conflict warning with default-unchecked force-overwrite checkbox and pre-restore safety notice', async () => {
    ensureTsxHooks();
    const { RewindDialogBody, RewindPreRestoreNotice, executeRewindCommitAction } = await import('../src/features/chat/RewindConfirmDialog.tsx');
    type CommitInputArg = Parameters<typeof executeRewindCommitAction>[0]['commitRewind'] extends (c: string, i: infer I) => unknown ? I : never;

    const bodyWithConflict = renderToStaticMarkup(
      React.createElement(RewindDialogBody, {
        loading: false,
        previewError: null,
        commitError: null,
        conflictRestoreFiles: null,
        committing: false,
        forceOverwriteUntracked: false,
        preRestoreRef: 'refs/mbot/checkpoints/c1/pre-restore-123-pre',
        onAbortAndRewind: () => undefined,
        preview: {
          conversationId: 'c1',
          targetMessageId: 'm1',
          includeTarget: true,
          messagesToRemove: 2,
          affectedFiles: [{ path: 'notes.txt', status: 'modified' }],
          canRestoreFiles: true,
          draftText: 'edit me',
          conflicts: [{ path: 'notes.txt', reason: 'untracked_collision', detail: 'Untracked file collision' }],
          wouldRestore: [],
          missingInRef: [],
        },
      }),
    );

    assert.match(bodyWithConflict, /data-testid="rewind-restore-conflicts"/);
    assert.match(bodyWithConflict, /notes\.txt/);
    assert.match(bodyWithConflict, /未跟踪冲突/);
    assert.match(bodyWithConflict, /强制覆盖未跟踪文件/);
    assert.match(bodyWithConflict, /data-testid="rewind-force-overwrite-toggle"/);
    assert.doesNotMatch(bodyWithConflict, /type="checkbox"[^>]*checked/);
    assert.match(bodyWithConflict, /data-testid="rewind-prerestore-notice"/);
    assert.match(bodyWithConflict, /已生成可撤销快照/);
    assert.match(bodyWithConflict, /refs\/mbot\/checkpoints\/c1\/pre-restore-123-pre/);

    const checkedNotice = renderToStaticMarkup(
      React.createElement(RewindPreRestoreNotice, { willCaptureSafetyRef: true }),
    );
    assert.match(checkedNotice, /data-testid="rewind-prerestore-hint"/);

    const commits: CommitInputArg[] = [];
    const toasts: Array<{ title: string; detail?: string }> = [];
    let closedCount = 0;

    const deps = {
      commitRewind: async (_cid: string, input: CommitInputArg) => {
        commits.push(input);
        return {
          conversationId: 'c1', threadId: null, targetMessageId: 'm1', includeTarget: true,
          removedMessageIds: ['m1'], removedCount: 1, restoredFiles: ['safe.txt'], draftText: 'edit',
          preRestoreRef: 'refs/mbot/checkpoints/c1/pre-restore-999-pre',
          restoreOk: input.forceOverwriteUntracked === true,
          failedFiles: input.forceOverwriteUntracked ? [] : ['notes.txt'],
        } as RewindCommitResult & { preRestoreRef: string; restoreOk: boolean; failedFiles: string[] };
      },
      setDraft: () => undefined,
      notifyToast: (t: { title: string; detail?: string }) => toasts.push(t),
      focusComposer: () => undefined,
      clearMessageEdit: () => undefined,
      onClose: () => { closedCount += 1; },
    };

    // Default safe refusal (forceOverwriteUntracked false -> not sent, restoreOk=false keeps dialog open)
    await executeRewindCommitAction(deps, { conversationId: 'c1', threadId: null, targetMessageId: 'm1', restoreFiles: true, forceOverwriteUntracked: false });
    assert.equal(commits[0]?.forceOverwriteUntracked, undefined);
    assert.equal(commits[0]?.capturePreRestoreRef, true);
    assert.equal(closedCount, 0);
    assert.match(toasts[0]?.detail ?? '', /pre-restore-999-pre/);

    // Explicit opt-in forwards forceOverwriteUntracked: true
    await executeRewindCommitAction(deps, { conversationId: 'c1', threadId: null, targetMessageId: 'm1', restoreFiles: true, forceOverwriteUntracked: true });
    assert.equal(commits[1]?.forceOverwriteUntracked, true);
    assert.equal(commits[1]?.capturePreRestoreRef, true);
    assert.equal(closedCount, 1);
  });

  it('wires /messages/:messageId/rewind-preview and guarded rewind flags in history-and-queue-routes.ts', async () => {
    const repoDir = makeTempDir('mbot-t121-git-');
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 't121@mbot.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'MBot T121'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'safe.txt'), 'v1\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'tracked-v1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const { DaemonSqliteStore } = await import('../../daemon-server/src/db/sqlite-store.ts');
    const { TurnSnapshotStore } = await import('../../daemon-server/src/db/turn-snapshot-store.ts');
    const { WorkspaceSnapshotService } = await import('../../daemon-server/src/orchestrator/workspace-snapshot-service.ts');
    const { createDaemonHttpServer } = await import('../../daemon-server/src/http/daemon-http-server.ts');

    const store = new DaemonSqliteStore(':memory:');
    const now = new Date().toISOString();
    store.createConversation({
      id: 'c-route', kind: 'dm', title: 'Route Test', replyMode: 'all', cwd: repoDir, keepAlive: false,
      members: [{ conversationId: 'c-route', partnerId: 'lead', role: 'lead', harness: 'agy', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    const { message: userMsg } = store.appendMessage({
      id: 'm-user-1', streamSeq: 1, conversationId: 'c-route', threadId: null, senderKind: 'user', senderId: 'user',
      content: 'turn 1', mentions: [], createdAt: now,
    });
    const snapStore = new TurnSnapshotStore(store.db);
    const snapSvc = new WorkspaceSnapshotService(snapStore);
    await snapSvc.capturePreTurnSnapshot({
      conversationId: 'c-route', threadId: null, userMessageId: userMsg.id, messageRowId: userMsg.rowId, cwd: repoDir,
    });

    // Mutate safe.txt and turn notes.txt into an untracked file colliding with checkpoint
    fs.writeFileSync(path.join(repoDir, 'safe.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['rm', '--cached', 'notes.txt'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'untracked-user-work\n', 'utf8');

    const commitCalls: unknown[] = [];
    const mockFacade = {
      store,
      getHealth: () => ({ ok: true }),
      previewConversationRewind: async () => ({
        conversationId: 'c-route', targetMessageId: userMsg.id, includeTarget: true,
        messagesToRemove: 1, affectedFiles: [{ path: 'safe.txt', status: 'modified' }, { path: 'notes.txt', status: 'modified' }],
        canRestoreFiles: true, draftText: 'turn 1',
      }),
      commitConversationRewind: async (_cid: string, input: unknown) => {
        commitCalls.push(input);
        return {
          conversationId: 'c-route', threadId: null, targetMessageId: userMsg.id, includeTarget: true,
          removedMessageIds: [userMsg.id], removedCount: 1, restoredFiles: [], draftText: 'turn 1',
        };
      },
    };

    const server = createDaemonHttpServer(mockFacade as never, { port: 0, stateDir: makeTempDir('mbot-t121-state-') });
    const addr = await server.start();
    try {
      const previewRes = await fetch(`${addr.baseUrl}/api/conversations/c-route/messages/${userMsg.id}/rewind-preview`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ includeTarget: true }),
      });
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as { ok: boolean; data: { conflicts: Array<{ path: string; reason: string }>; wouldRestore: string[] } };
      assert.equal(previewJson.ok, true);
      assert.deepEqual(previewJson.data.wouldRestore, ['safe.txt']);
      assert.equal(previewJson.data.conflicts.find((c) => c.path === 'notes.txt')?.reason, 'untracked_collision');

      // Guarded commit without forceOverwriteUntracked refuses clobbering notes.txt and captures preRestoreRef
      const safeCommitRes = await fetch(`${addr.baseUrl}/api/conversations/c-route/rewind`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetMessageId: userMsg.id, includeTarget: true, restoreFiles: true, capturePreRestoreRef: true }),
      });
      assert.equal(safeCommitRes.status, 200);
      const safeCommitJson = (await safeCommitRes.json()) as { ok: boolean; data: { restoreOk: boolean; restoredFiles: string[]; failedFiles: string[]; preRestoreRef?: string } };
      assert.equal(safeCommitJson.data.restoreOk, false);
      assert.deepEqual(safeCommitJson.data.restoredFiles, ['safe.txt']);
      assert.deepEqual(safeCommitJson.data.failedFiles, ['notes.txt']);
      assert.ok(safeCommitJson.data.preRestoreRef?.startsWith('refs/mbot/checkpoints/'));
      assert.equal(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8'), 'untracked-user-work\n');
      assert.equal(fs.readFileSync(path.join(repoDir, 'safe.txt'), 'utf8'), 'v1\n');
      assert.equal(commitCalls.length, 1);

      // Guarded commit with forceOverwriteUntracked: true overwrites remaining colliding notes.txt
      const forcedCommitRes = await fetch(`${addr.baseUrl}/api/conversations/c-route/rewind`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetMessageId: userMsg.id, includeTarget: true, restoreFiles: true, forceOverwriteUntracked: true, capturePreRestoreRef: true }),
      });
      assert.equal(forcedCommitRes.status, 200);
      const forcedJson = (await forcedCommitRes.json()) as { ok: boolean; data: { restoreOk: boolean; restoredFiles: string[] } };
      assert.equal(forcedJson.data.restoreOk, true);
      assert.deepEqual(forcedJson.data.restoredFiles, ['notes.txt']);
      assert.equal(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8'), 'tracked-v1\n');
    } finally {
      await server.stop();
      store.close();
    }
  });
});

describe('T121 Pillar 4: CSS Token Hygiene & AST Complexity/Line Budgets', () => {
  it('enforces T90-Perf CSS rules (0 blur, 0 -webkit-overflow-scrolling, 100% tokens.css vars) and <=500L/<=50L/CC<=10 budgets', () => {
    const css = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/chatOutlineRail.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
    assert.equal(/backdrop-filter\s*:\s*blur\(/i.test(css), false);
    assert.equal(/-webkit-overflow-scrolling/i.test(css), false);
    assert.ok(css.split('\n').length <= 120, 'chatOutlineRail.css must be <= 120 lines');

    const declaredTokens = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const match of css.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
      assert.ok(declaredTokens.has(match[1]), `Token ${match[1]} must exist in tokens.css`);
    }

    const codeFiles = [
      { rel: 'packages/daemon-server/src/http/history-and-queue-routes.ts', maxLines: 450 },
      { rel: 'packages/web-ui/src/features/chat/ChatOutlineRail.tsx', maxLines: 220 },
      { rel: 'packages/web-ui/src/features/chat/ChatTimelinePane.tsx', maxLines: 500 },
      { rel: 'packages/web-ui/src/features/chat/RewindConfirmDialog.tsx', maxLines: 495 },
      { rel: 'packages/web-ui/src/features/chat/landmarkFocusCycle.ts', maxLines: 120 },
    ];
    for (const entry of codeFiles) {
      const abs = path.join(REPO_ROOT, entry.rel);
      const content = fs.readFileSync(abs, 'utf8');
      const lineCount = content.split(/\r?\n/).length;
      assert.ok(lineCount <= entry.maxLines, `${entry.rel} exceeded ${entry.maxLines}L (${lineCount})`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, entry.rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${entry.rel}:${start + 1} exceeded 50 lines (${end - start + 1})`);
          const cc = computeCyclomaticComplexity(node);
          assert.ok(cc <= 10, `${entry.rel}:${start + 1} exceeded CC<=10 (${cc})`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  });
});
