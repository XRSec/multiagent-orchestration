/**
 * Purpose: Track T90 verification suite for incremental streaming Markdown, deferred code highlighting, visibility batcher pause/flush, and CSS cleanup.
 * Context: Covers markdownStreaming.ts, MarkdownContent.tsx, sseDeltaBatcher.ts, global.css, settings.css, and chat stylesheets.
 * Exports/Usage: Executed via `node --test tests/t90-perf-markdown-and-batcher.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeIncrementalSettledBlocks, splitMarkdownForStreaming } from '../src/features/chat/markdownStreaming.ts';
import { createSseDeltaBatcher, type VisibilityAdapter } from '../src/store/sseDeltaBatcher.ts';
import type { DaemonStreamEnvelope, NormalizedTurnEvent } from '../src/types/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_UI_SRC = path.resolve(__dirname, '../src');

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

function makeDeltaEnv(seq: number, kind: 'text_delta' | 'thinking_delta', delta: string): DaemonStreamEnvelope {
  return {
    seq,
    timestamp: `2026-12-10T10:00:${String(seq).padStart(2, '0')}Z`,
    conversationId: 'conv-t90',
    threadId: null,
    payload: {
      type: 'turn_event',
      daemonSessionId: 'ds-t90',
      event: {
        seq,
        timestamp: `2026-12-10T10:00:${String(seq).padStart(2, '0')}Z`,
        sessionId: 'ds-t90',
        turnId: 'turn-t90',
        partnerId: 'lead-orchestrator',
        kind,
        delta,
      } as unknown as NormalizedTurnEvent,
    },
  };
}

describe('T90.4 Incremental streaming Markdown & deferred code tokenization', () => {
  it('splits completed blocks from active trailing block and preserves settled block object identity', () => {
    const step1 = splitMarkdownForStreaming('First block.\n\nStreaming second', true);
    assert.equal(step1.settledSource, 'First block.\n');
    assert.equal(step1.trailingSource, 'Streaming second');
    assert.equal(step1.hasUnclosedFence, false);

    const cache1 = computeIncrementalSettledBlocks(step1.settledSource, null);
    assert.equal(cache1.blocks.length, 1);

    // Next token extends trailing paragraph: settledSource is unchanged, cache reference stays identical
    const step2 = splitMarkdownForStreaming('First block.\n\nStreaming second line', true);
    const cache2 = computeIncrementalSettledBlocks(step2.settledSource, cache1);
    assert.equal(cache2, cache1);

    // Closing a new block appends only new block AST while preserving cache1.blocks[0] reference
    const step3 = splitMarkdownForStreaming('First block.\n\nSecond block.\n\n```ts\nconst a = 1;', true);
    assert.equal(step3.hasUnclosedFence, true);
    assert.equal(step3.trailingSource, '```ts\nconst a = 1;');
    const cache3 = computeIncrementalSettledBlocks(step3.settledSource, cache2);
    assert.equal(cache3.blocks.length, 2);
    assert.equal(cache3.blocks[0], cache1.blocks[0], 'Settled block AST reference must stay immutable');
  });

  it('defers tokenizeCodeLine spans when streaming=true and highlights when settled', async () => {
    ensureTsxHooks();
    const { MarkdownContent } = await import('../src/features/chat/MarkdownContent.tsx');
    const sample = '# Title\n\n```ts\nconst answer = 42;\n';

    const streamingHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: sample, streaming: true }));
    assert.match(streamingHtml, /data-code-deferred="true"/);
    assert.equal(streamingHtml.includes('mbot-tok-keyword'), false, 'Must not synchronously tokenize code while streaming');

    const settledHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: `${sample}\`\`\``, streaming: false }));
    assert.equal(settledHtml.includes('data-code-deferred="true"'), false);
    assert.match(settledHtml, /mbot-tok-keyword/);
    assert.match(settledHtml, /mbot-tok-number/);
  });
});

describe('T90.5 Visibility-aware sseDeltaBatcher & CSS compositing cleanup', () => {
  it('pauses delta frame commits when hidden, cancels pending rAF, and flushes once on return to visible', () => {
    let visState = 'hidden';
    let hiddenAttr = false;
    const listeners = new Set<() => void>();
    const visibility: VisibilityAdapter = {
      getVisibilityState: () => visState,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      setHiddenAttribute: (h) => { hiddenAttr = h; },
    };

    const frames = new Map<number, () => void>();
    let nextId = 1;
    const flushedBatches: DaemonStreamEnvelope[][] = [];
    const batcher = createSseDeltaBatcher((batch) => flushedBatches.push([...batch]), {
      visibility,
      scheduleFrame: (cb) => { const id = nextId++; frames.set(id, cb); return id; },
      cancelFrame: (id) => { frames.delete(id); },
    });

    assert.equal(batcher.isVisibilityPaused(), true);
    assert.equal(hiddenAttr, true);

    batcher.enqueue(makeDeltaEnv(1, 'thinking_delta', 'Step '));
    batcher.enqueue(makeDeltaEnv(2, 'text_delta', 'Hello '));
    batcher.enqueue(makeDeltaEnv(3, 'text_delta', 'world'));
    assert.equal(frames.size, 0, 'Must not schedule rAF while document is hidden');
    assert.equal(flushedBatches.length, 0);
    assert.equal(batcher.pendingCount(), 3);

    // Transition back to visible -> single coalesced flush
    visState = 'visible';
    for (const fn of listeners) fn();
    assert.equal(batcher.isVisibilityPaused(), false);
    assert.equal(hiddenAttr, false);
    assert.equal(flushedBatches.length, 1);
    assert.equal(flushedBatches[0].length, 3);
    assert.equal(batcher.pendingCount(), 0);

    // Transition to hidden while an rAF is queued -> cancels queued frame
    batcher.enqueue(makeDeltaEnv(4, 'text_delta', 'Next'));
    assert.equal(frames.size, 1);
    visState = 'hidden';
    for (const fn of listeners) fn();
    assert.equal(frames.size, 0, 'Pending rAF must be cancelled on hide');
    assert.equal(flushedBatches.length, 1);

    // Non-delta event still flushes pending deltas before itself in strict order
    batcher.enqueue({
      seq: 5,
      timestamp: '2026-12-10T10:00:05Z',
      conversationId: 'conv-t90',
      threadId: null,
      payload: { type: 'partner_skipped', partnerId: 'p1', reason: 'not_mentioned' },
    });
    assert.equal(flushedBatches.length, 3);
    assert.equal(flushedBatches[1][0].seq, 4);
    assert.equal(flushedBatches[2][0].seq, 5);
    batcher.dispose();
  });

  it('removes backdrop-filter from global.css, -webkit-overflow-scrolling from settings.css, and adds safe containment', () => {
    const globalCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/global.css'), 'utf8');
    const settingsCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/settings/settings.css'), 'utf8');
    const trajectoryCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/trajectory.css'), 'utf8');
    const interleavedCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/interleavedSegments.css'), 'utf8');

    assert.equal(/backdrop-filter\s*:/i.test(globalCss), false, 'global.css must not use backdrop-filter');
    assert.match(globalCss, /\[data-window-hidden='true'\]/);
    assert.equal(/-webkit-overflow-scrolling/i.test(settingsCss), false, 'settings.css must not use -webkit-overflow-scrolling');
    assert.match(trajectoryCss, /contain:\s*layout style;/);
    assert.match(interleavedCss, /contain:\s*layout style;/);
    assert.equal(/will-change\s*:/i.test(trajectoryCss), false);
  });
});
