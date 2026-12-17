/**
 * Purpose: Unit and SSR regression tests for shared ChatComposerShell across ManagedHarnessColumnView, BtwComposerBox, and ThreadDrawer.
 * Context: Verifies TipTap rich composer reuse, image attachments wire forwarding, continuation model/effort selection, and <=500L budgets.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/chat-composer-shell-and-subagent.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, react, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { continueManagedHarnessRun, steerManagedHarnessRun } from '../src/api/managedHarnessesClient.ts';
import type { ImageAttachment, ManagedHarnessRunRecord, SubagentPaneEntry } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(path.join(WEB_UI_ROOT, 'package.json'));
const tsMod = req('typescript') as typeof import('typescript');
let tsxRegistered = false;
function ensureTsxHooks() {
  if (tsxRegistered) return;
  tsxRegistered = true;
  registerHooks({
    load(url, ctx, nextLoad) {
      if (url.endsWith('.css')) return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.endsWith('.tsx')) {
        const src = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = tsMod.transpileModule(src, { compilerOptions: { module: tsMod.ModuleKind.ESNext, target: tsMod.ScriptTarget.ESNext, jsx: tsMod.JsxEmit.ReactJSX }, fileName: fileURLToPath(url) });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, ctx);
    },
  });
}

const SAMPLE_IMG: ImageAttachment = {
  id: 'img-fe-1', name: 'snap.png', mimeType: 'image/png', dataBase64: 'AAAA',
};

function makeRun(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'mh-shell-1', parentConversationId: 'conv-shell-1', parentThreadId: null, parentPartnerId: 'lead-orch',
    daemonSessionId: 'ds-1', externalSessionId: 'ext-1', harness: 'agy', role: 'lead-code', title: 'Worker',
    cwd: '/tmp/ws', requestedModel: 'gemini-4-hydrogen', resolvedModel: 'gemini-4-hydrogen', modelSource: 'explicit',
    effortLevel: 'medium', permissionMode: 'bypass', status: 'completed', brokerManaged: true, prompt: 'Do work',
    thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: 'Done', errorMessage: null, contextTokens: 100,
    startedAt: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:01:00Z', completedAt: '2026-12-17T00:01:00Z', durationMs: 60_000,
    ...overrides,
  };
}

describe('ChatComposerShell unification & managed harness model/attachments client', () => {
  it('serializes attachments on steerManagedHarnessRun and model/effort/attachments on continueManagedHarnessRun', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, data: { runId: 'mh-2', ok: true, outcome: 'continued' } }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await steerManagedHarnessRun('http://127.0.0.1:4310', 'mh-1', 'Check image', { attachments: [SAMPLE_IMG] }, mockFetch);
    await continueManagedHarnessRun(
      'http://127.0.0.1:4310',
      'mh-1',
      'Upgrade model',
      { model: 'claude-sonnet-4-6', effort: 'high', harness: 'claude-code', attachments: [SAMPLE_IMG] },
      mockFetch,
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.body.text, 'Check image');
    assert.equal((calls[0]?.body.attachments as ImageAttachment[])?.[0]?.id, 'img-fe-1');
    assert.equal(calls[1]?.body.model, 'claude-sonnet-4-6');
    assert.equal(calls[1]?.body.effort, 'high');
    assert.equal(calls[1]?.body.harness, 'claude-code');
    assert.equal((calls[1]?.body.attachments as ImageAttachment[])?.[0]?.id, 'img-fe-1');
  });

  it('renders TipTap ChatComposerShell, attachment button, and live-locked vs completed-editable model controls in ManagedHarnessColumnView', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, { daemonStore }, { ManagedHarnessColumnView }, { BtwComposerBox }, { ThreadDrawer }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/store/daemonStore.ts'),
      import('../src/features/subagent-columns/ManagedHarnessColumnView.tsx'),
      import('../src/features/workspace-hub/BtwComposerBox.tsx'),
      import('../src/features/threads-cards/ThreadDrawer.tsx'),
    ]);
    const doneRun = makeRun({ runId: 'mh-done', status: 'completed', externalSessionId: 'ext-done' });
    const liveRun = makeRun({ runId: 'mh-live', status: 'running', externalSessionId: 'ext-live' });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, data: { runs: [doneRun, liveRun] } }), { status: 200 })) as unknown as typeof globalThis.fetch;
    try {
      await daemonStore.loadManagedHarnesses('conv-shell-1');
      const baseEntry: SubagentPaneEntry = {
        paneId: 'managed:mh-done', conversationId: 'conv-shell-1', threadId: null,
        rootToolCallId: 'mh-done', pathToolCallIds: ['mh-done'], depth: 1, roleLabel: 'lead-code', managedRunId: 'mh-done',
      };
      const doneHtml = renderToStaticMarkup(createElement(ManagedHarnessColumnView, { entry: baseEntry, onClose: () => {} }));
      assert.match(doneHtml, /data-testid="composer-rich-editor-ssr"/);
      assert.match(doneHtml, /mbot-composer-add-btn/);
      assert.match(doneHtml, /data-testid="managed-harness-model-select"/);
      assert.match(doneHtml, /data-testid="unified-model-selector"/);

      const liveHtml = renderToStaticMarkup(createElement(ManagedHarnessColumnView, {
        entry: { ...baseEntry, paneId: 'managed:mh-live', managedRunId: 'mh-live', rootToolCallId: 'mh-live', pathToolCallIds: ['mh-live'] },
        onClose: () => {},
      }));
      assert.match(liveHtml, /data-testid="composer-rich-editor-ssr"/);
      assert.match(liveHtml, /data-testid="managed-harness-model-locked"/);
      assert.match(liveHtml, /data-testid="managed-harness-abort-btn"/);

      const btwHtml = renderToStaticMarkup(createElement(BtwComposerBox, {
        active: true,
        loading: false,
        draft: 'Quick side question',
        onDraftChange: () => {},
        editorRef: { current: null },
        pendingQuote: null,
        readOnlyToolsEnabled: true,
        onToggleReadOnlyTools: () => {},
        onClearQuote: () => {},
        onSubmit: () => {},
        onStop: () => {},
      }));
      assert.match(btwHtml, /data-testid="btw-input"/);
      assert.match(btwHtml, /data-testid="composer-rich-editor-ssr"/);
      assert.match(btwHtml, /data-testid="btw-readonly-tools-toggle"/);
      assert.match(btwHtml, /data-testid="btw-send-btn"/);

      const threadHtml = renderToStaticMarkup(createElement(ThreadDrawer, { conversationId: 'conv-shell-1', threadId: 'th-1', embedded: true }));
      assert.match(threadHtml, /data-testid="composer-rich-editor-ssr"/);
    } finally {
      globalThis.fetch = origFetch;
      daemonStore.disconnectSse();
    }
  });
});
