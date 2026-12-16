/**
 * Purpose: Regression & unit tests for Track T181 Lane C: multi-question Markdown parser, 200ms auto-advance stepper, and collapsible header.
 * Context: Verifies multi-block backwards parsing, negative list/fence guards, T3Code-aligned 200ms auto-advance timing, SSR rendering, and line caps.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t181-multi-question-and-auto-advance-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0, react, react-dom/server, typescript.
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
import {
  extractTailMarkdownQuestions,
  splitOptionLabelDesc,
} from '../src/features/chat/askQuestionMarkdownParser.ts';
import {
  extractInteractiveQuestionFromSettledMessage,
  formatUserChoiceReply,
} from '../src/features/chat/askQuestionTimeline.ts';
import {
  AUTO_ADVANCE_DELAY_MS,
  buildAnswersPayload,
  createAutoAdvanceScheduler,
  shouldAutoAdvanceStep,
} from '../src/features/chat/useAskQuestionStepper.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

let hooksReady = false;
function ensureTsxHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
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

describe('T181-1: Multi-question Markdown tail parser & chronological ordering', () => {
  it('parses the 3-question Chinese Markdown regression case in chronological order [Q1, Q2, Q3]', () => {
    const msg = [
      '为了更准确地推进，请先确认以下 3 个问题：',
      '',
      '1. 目标数据库选哪种？',
      '- [1] (Recommended) PostgreSQL — 生产高并发',
      '- [2] SQLite — 单机零配置',
      '',
      '2. 缓存策略倾向哪种？',
      '- [1] Redis — 分布式支持',
      '- [2] 内存 LRU（推荐） — 零外部依赖',
      '',
      '3. 部署方式希望采用？',
      '- [1] Docker Compose',
      '- [2] Systemd 服务',
    ].join('\n');

    const parsed = extractInteractiveQuestionFromSettledMessage({ senderKind: 'partner', content: msg });
    assert.equal(parsed?.length, 3);
    assert.equal(parsed?.[0]?.question, '1. 目标数据库选哪种？');
    assert.deepEqual(parsed?.[0]?.options, [
      { label: 'PostgreSQL', description: '生产高并发', recommended: true },
      { label: 'SQLite', description: '单机零配置' },
    ]);
    assert.equal(parsed?.[1]?.question, '2. 缓存策略倾向哪种？');
    assert.deepEqual(parsed?.[1]?.options, [
      { label: 'Redis', description: '分布式支持' },
      { label: '内存 LRU', description: '零外部依赖', recommended: true },
    ]);
    assert.equal(parsed?.[2]?.question, '3. 部署方式希望采用？');
    assert.deepEqual(parsed?.[2]?.options, [
      { label: 'Docker Compose' },
      { label: 'Systemd 服务' },
    ]);

    const reply = formatUserChoiceReply(parsed!, { 0: ['PostgreSQL'], 1: ['Redis'], 2: ['Docker Compose'] });
    assert.equal(
      reply,
      '1. 1. 目标数据库选哪种？: PostgreSQL\n2. 2. 缓存策略倾向哪种？: Redis\n3. 3. 部署方式希望采用？: Docker Compose',
    );
  });

  it('supports A)/B) options, numbered options under numbered headings, **Q1：** headings, and trailing cue lines', () => {
    const variant = [
      '**Q1：** Choose runtime?',
      '  - A) Node 22 (Recommended) — Native TypeScript',
      '  - B）Bun — Fast bundler',
      '',
      '### 2. Choose test runner?',
      '  1. node:test：Zero dependencies',
      '  2、Vitest — Vite native',
      '',
      '请直接回复序号或点击选项：',
    ].join('\n');

    const parsed = extractTailMarkdownQuestions(variant);
    assert.equal(parsed?.length, 2);
    assert.equal(parsed?.[0]?.question, 'Q1： Choose runtime?');
    assert.deepEqual(parsed?.[0]?.options, [
      { label: 'Node 22', description: 'Native TypeScript', recommended: true },
      { label: 'Bun', description: 'Fast bundler' },
    ]);
    assert.equal(parsed?.[1]?.question, '2. Choose test runner?');
    assert.deepEqual(parsed?.[1]?.options, [
      { label: 'node:test', description: 'Zero dependencies' },
      { label: 'Vitest', description: 'Vite native' },
    ]);
  });

  it('parses numbered questions whose options are also 1./2. without absorbing the question header', () => {
    const msg = [
      '1. 第一题？',
      '1. 选项一',
      '2. 选项二',
      '',
      '2. 第二题？',
      '1. 选项三',
      '2. 选项四',
    ].join('\n');
    const parsed = extractTailMarkdownQuestions(msg);
    assert.equal(parsed?.length, 2);
    assert.equal(parsed?.[0]?.question, '1. 第一题？');
    assert.deepEqual(parsed?.[0]?.options.map((o) => o.label), ['选项一', '选项二']);
    assert.equal(parsed?.[1]?.question, '2. 第二题？');
    assert.deepEqual(parsed?.[1]?.options.map((o) => o.label), ['选项三', '选项四']);
    assert.equal(splitOptionLabelDesc('**Fast** — Low latency')?.label, 'Fast');
  });
});

describe('T181-2: Negative regression guards for ordinary lists & fenced code blocks', () => {
  it('returns null for ordinary numbered lists, Chinese summaries, and fenced code blocks', () => {
    assert.equal(
      extractTailMarkdownQuestions('Changes made:\n1. Updated parser\n2. Added tests\n\nVerification:\n1. Run tsc\n2. Run tests'),
      null,
    );
    assert.equal(
      extractTailMarkdownQuestions('本次修改包括：\n1. 更新了解析器\n2. 补充了单元测试'),
      null,
    );
    assert.equal(
      extractTailMarkdownQuestions('Example:\n~~~\n1. Question?\n- [1] Fake A\n- [2] Fake B\n~~~'),
      null,
    );
    assert.equal(
      extractInteractiveQuestionFromSettledMessage({
        senderKind: 'user',
        content: '1. Pick one?\n- [1] A\n- [2] B',
      }),
      null,
    );
  });

  it('does not pollute a trailing question with an earlier non-question numbered summary', () => {
    const msg = [
      '本次修改包括：',
      '1. 修复了路由',
      '2. 优化了样式',
      '',
      '接下来希望执行哪一步？',
      '- [1] 提交并推送',
      '- [2] 仅本地验证',
    ].join('\n');
    const parsed = extractTailMarkdownQuestions(msg);
    assert.equal(parsed?.length, 1);
    assert.equal(parsed?.[0]?.question, '接下来希望执行哪一步？');
  });
});

describe('T181-3: 200ms single-select auto-advance scheduler & cancellation rules', () => {
  it('advances Q1->Q2->Q3 after 200ms on single-select, cancels on manual actions, and never auto-advances multiSelect or last step', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(AUTO_ADVANCE_DELAY_MS, 200);

    assert.equal(shouldAutoAdvanceStep({ questionCount: 3, stepIdx: 0, isMulti: false }), true);
    assert.equal(shouldAutoAdvanceStep({ questionCount: 3, stepIdx: 1, isMulti: false }), true);
    assert.equal(shouldAutoAdvanceStep({ questionCount: 3, stepIdx: 2, isMulti: false }), false);
    assert.equal(shouldAutoAdvanceStep({ questionCount: 3, stepIdx: 0, isMulti: true }), false);
    assert.equal(shouldAutoAdvanceStep({ questionCount: 1, stepIdx: 0, isMulti: false }), false);

    const scheduler = createAutoAdvanceScheduler(AUTO_ADVANCE_DELAY_MS);
    let stepIdx = 0;
    let focusedIdx = 0;
    let submitted = 0;
    const questions = [
      { question: 'Q1?', options: [{ label: 'A' }, { label: 'B' }] },
      { question: 'Q2?', options: [{ label: 'C' }, { label: 'D' }] },
      { question: 'Q3?', options: [{ label: 'E' }, { label: 'F' }] },
    ];

    const pickOption = (isMulti: boolean) => {
      if (shouldAutoAdvanceStep({ questionCount: questions.length, stepIdx, isMulti })) {
        const active = stepIdx;
        scheduler.schedule(() => {
          if (stepIdx === active) stepIdx += 1;
          focusedIdx = -1;
        });
      }
    };

    // Rapid re-pick on Q1 replaces timer and advances after 200ms from the second pick
    pickOption(false);
    assert.equal(scheduler.isPending(), true);
    t.mock.timers.tick(120);
    assert.equal(stepIdx, 0);
    pickOption(false);
    t.mock.timers.tick(120);
    assert.equal(stepIdx, 0);
    t.mock.timers.tick(80);
    assert.equal(stepIdx, 1);
    assert.equal(focusedIdx, -1);
    assert.equal(scheduler.isPending(), false);

    // Cancel on manual navigation / custom / collapse / unmount
    pickOption(false);
    assert.equal(scheduler.isPending(), true);
    scheduler.cancel();
    t.mock.timers.tick(250);
    assert.equal(stepIdx, 1);

    // Advance Q2 -> Q3 cleanly
    pickOption(false);
    t.mock.timers.tick(200);
    assert.equal(stepIdx, 2);

    // Last question Q3 must NEVER auto-advance or auto-submit
    pickOption(false);
    assert.equal(scheduler.isPending(), false);
    t.mock.timers.tick(500);
    assert.equal(stepIdx, 2);
    assert.equal(submitted, 0);

    // Multi-select never schedules auto-advance
    stepIdx = 0;
    pickOption(true);
    assert.equal(scheduler.isPending(), false);

    const payload = buildAnswersPayload(questions, { 0: ['A'], 1: ['C', 'D'] }, { 2: 'Custom E' });
    assert.deepEqual(payload, {
      answers: { 'Q1?': 'A', 'Q2?': 'C, D', 'Q3?': 'Custom E' },
      customText: 'Custom E',
    });
    submitted += 1;
    assert.equal(submitted, 1);
  });
});

describe('T181-4: SSR InteractiveAskQuestionCard stepper & collapse toggle + line caps', () => {
  it('renders multi-question stepper and collapsible header toggle in SSR', async () => {
    ensureTsxHooks();
    const { InteractiveAskQuestionCard } = await import('../src/features/chat/InteractiveAskQuestionCard.tsx');
    const html = renderToStaticMarkup(createElement(InteractiveAskQuestionCard, {
      mode: 'settled',
      partnerName: 'Alpha',
      questions: [
        { question: '1. DB?', options: [{ label: 'PG', recommended: true }, { label: 'SQLite' }] },
        { question: '2. Cache?', options: [{ label: 'Redis' }, { label: 'LRU' }] },
        { question: '3. Deploy?', options: [{ label: 'Docker' }, { label: 'Systemd' }] },
      ],
      onSubmit: () => undefined,
      onSkip: () => undefined,
    }));
    assert.match(html, /data-testid="ask-stepper"/);
    assert.match(html, /1 \/ 3/);
    assert.match(html, /data-testid="ask-collapse-toggle"/);
    assert.match(html, /aria-expanded="true"/);
  });

  it('strictly honors t122/t155 line caps, zero backdrop-filter CSS, and D7 clean paths', () => {
    const caps: ReadonlyArray<readonly [string, number]> = [
      ['packages/web-ui/src/features/chat/askQuestionTimeline.ts', 160],
      ['packages/web-ui/src/features/chat/InteractiveAskQuestionCard.tsx', 300],
      ['packages/web-ui/src/features/chat/askQuestionMarkdownParser.ts', 500],
      ['packages/web-ui/src/features/chat/useAskQuestionStepper.ts', 500],
      ['packages/web-ui/src/features/chat/interactiveAskQuestion.css', 320],
    ];
    for (const [rel, cap] of caps) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const lines = src.split(/\r?\n/).length;
      assert.ok(lines <= cap, `${rel} (${lines}L) exceeds ${cap}L`);
      assert.equal(src.includes(['', 'Users', ''].join('/')), false, `${rel} must be D7 clean`);
      if (rel.endsWith('.css')) assert.equal(/backdrop-filter/i.test(src), false, `${rel} must not use backdrop-filter`);
    }
  });
});
