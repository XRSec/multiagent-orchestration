/**
 * Purpose: Comprehensive unit, ProseMirror schema, SSR, and AST/CC/line-budget tests for Track T180 Lane A (TipTap inline atomic chips).
 * Context: Verifies composerTokenCodec, ComposerChipNode, ComposerRichEditor SSR, and composerRichEditor.css without browser DOM globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t180-tiptap-inline-chips.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server, @tiptap/*.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { DiscoveredSkillSummary } from '../src/types/index.ts';
import type { ComposerChipContext } from '../src/features/composer/composerEditorHandle.ts';
import {
  plainOffsetToPmPos,
  plainTextToTipTapDoc,
  pmPosToPlainOffset,
  tipTapDocToPlainText,
  type ComposerTipTapDoc,
} from '../src/features/composer/composerTokenCodec.ts';
import type { ComposerChipAttrs } from '../src/features/composer/composerEditorHandle.ts';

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

function makeSkill(overrides: Partial<DiscoveredSkillSummary> & { id: string }): DiscoveredSkillSummary {
  return {
    name: overrides.name ?? overrides.id,
    description: overrides.description ?? `${overrides.id} desc`,
    source: overrides.source ?? 'mbot',
    sourceDir: `.mbot/skills/${overrides.id}`,
    skillMdPath: `.mbot/skills/${overrides.id}/SKILL.md`,
    disableModelInvocation: false,
    imported: true,
    ...overrides,
  };
}

const SAMPLE_CTX: ComposerChipContext = {
  skills: [
    makeSkill({ id: 'agent-first-docs', name: 'Agent First Docs', description: 'Maintains Agent-First docs', source: 'mbot' }),
    makeSkill({ id: 'repo-audit', name: 'Repo Audit', description: 'Audit workspace structure', source: 'workspace' }),
  ],
  mentionCandidates: [
    { id: 'lead', label: 'Lead Architect', subtitle: 'Lead · agy' },
    { id: 'arch@node-b', label: 'Remote Arch', subtitle: 'node-b · 跨机' },
    { id: 'all', label: '@all', subtitle: '通知全部成员', isAll: true },
  ],
  conversations: [
    { id: 'conv_15dbd8ac-4997-4435-8ea1-2c6f218545f', title: 'MBot 核心开发群' },
    { id: 'conv_abc123', title: '架构评审会话' },
  ],
};

function collectChipsFromDoc(doc: ComposerTipTapDoc): ComposerChipAttrs[] {
  const chips: ComposerChipAttrs[] = [];
  for (const block of doc.content) {
    for (const node of block.content ?? []) {
      if (node.type === 'composerChip' && node.attrs) chips.push(node.attrs as ComposerChipAttrs);
    }
  }
  return chips;
}

test('plainTextToTipTapDoc tokenizes /skill, @partner, federated @partner@node, and deep links with lossless round-trip', () => {
  const convUrl = 'mbot://chat/conv_15dbd8ac-4997-4435-8ea1-2c6f218545f?msg=msg_42';
  const cases = [
    '',
    'Hello world',
    '请用 /Agent-First-Docs 检查文档，并通知 @lead 和 @arch@node-b。',
    `请看 ${convUrl}. 另外还有 ?conv=conv_abc123 和 https://mbot.local/?conv=conv_abc123`,
    '第一行 /repo-audit \n\n第三行 @all 结尾\n',
    'Markdown link [自定义标题](mbot://chat/conv_abc123) 保留原样',
  ];
  for (const text of cases) {
    const doc = plainTextToTipTapDoc(text, SAMPLE_CTX);
    assert.equal(tipTapDocToPlainText(doc), text, `Round-trip failed for: ${JSON.stringify(text)}`);
  }

  const mixed = `请用 /Agent-First-Docs 配合 @lead 与 @arch@node-b 查看 ${convUrl}.`;
  const chips = collectChipsFromDoc(plainTextToTipTapDoc(mixed, SAMPLE_CTX));
  assert.equal(chips.length, 4);
  assert.deepEqual(chips[0], {
    kind: 'skill',
    raw: '/Agent-First-Docs',
    id: 'agent-first-docs',
    label: 'Agent First Docs',
    sourceLabel: 'MBot',
    description: 'Maintains Agent-First docs',
  });
  assert.deepEqual(chips[1], { kind: 'mention', raw: '@lead', id: 'lead', label: 'Lead Architect' });
  assert.deepEqual(chips[2], { kind: 'mention', raw: '@arch@node-b', id: 'arch@node-b', label: 'Remote Arch' });
  assert.deepEqual(chips[3], {
    kind: 'link',
    raw: convUrl,
    id: 'conv_15dbd8ac-4997-4435-8ea1-2c6f218545f',
    convId: 'conv_15dbd8ac-4997-4435-8ea1-2c6f218545f',
    messageId: 'msg_42',
    href: convUrl,
    label: 'MBot 核心开发群',
  });
});

test('tokenizer skips fenced code blocks, inline code, paths, emails, and unknown tokens', () => {
  const fenced = [
    'Normal /agent-first-docs ',
    '```ts',
    '/agent-first-docs @lead mbot://chat/conv_abc123',
    '```',
    'Inline `/repo-audit` and `@lead` and `mbot://chat/conv_abc123` stay raw.',
    'Path /agent-first-docs/extra and email dev@lead.com and unknown /missing-skill @nobody stay raw.',
  ].join('\n');

  const doc = plainTextToTipTapDoc(fenced, SAMPLE_CTX);
  assert.equal(tipTapDocToPlainText(doc), fenced);
  const chips = collectChipsFromDoc(doc);
  assert.equal(chips.length, 1);
  assert.equal(chips[0]?.id, 'agent-first-docs');
});

test('activeCursorOffset prevents premature chipification while typing /skill or @mention, but chipifies links and completed tokens', () => {
  const typingSkill = '/agent-first-docs';
  assert.equal(collectChipsFromDoc(plainTextToTipTapDoc(typingSkill, SAMPLE_CTX, { activeCursorOffset: typingSkill.length })).length, 0);

  const completedSkill = '/agent-first-docs ';
  assert.equal(collectChipsFromDoc(plainTextToTipTapDoc(completedSkill, SAMPLE_CTX, { activeCursorOffset: completedSkill.length })).length, 1);

  const punctSkill = '/agent-first-docs,';
  assert.equal(collectChipsFromDoc(plainTextToTipTapDoc(punctSkill, SAMPLE_CTX, { activeCursorOffset: punctSkill.length })).length, 1);

  const typingMention = 'hi @lead';
  assert.equal(collectChipsFromDoc(plainTextToTipTapDoc(typingMention, SAMPLE_CTX, { activeCursorOffset: typingMention.length })).length, 0);

  const completedMention = 'hi @lead ';
  assert.equal(collectChipsFromDoc(plainTextToTipTapDoc(completedMention, SAMPLE_CTX, { activeCursorOffset: completedMention.length })).length, 1);

  const pastedLink = 'mbot://chat/conv_abc123';
  assert.equal(collectChipsFromDoc(plainTextToTipTapDoc(pastedLink, SAMPLE_CTX, { activeCursorOffset: pastedLink.length })).length, 1);
});

test('PM <-> plain offset mapping aligns across inline atom chips, newlines, and real TipTap/ProseMirror Node schema', async () => {
  ensureTsxHooks();
  const [{ getSchema }, { Document }, { Paragraph }, { Text }, { HardBreak }, { ComposerChipNode }] = await Promise.all([
    import('@tiptap/core'),
    import('@tiptap/extension-document'),
    import('@tiptap/extension-paragraph'),
    import('@tiptap/extension-text'),
    import('@tiptap/extension-hard-break'),
    import('../src/features/composer/ComposerChipNode.tsx'),
  ]);

  const schema = getSchema([Document, Paragraph, Text, HardBreak, ComposerChipNode]);
  const text = 'hi /agent-first-docs ok\n@lead go';
  const docJson = plainTextToTipTapDoc(text, SAMPLE_CTX);
  const pmDoc = schema.nodeFromJSON(docJson);

  assert.equal(tipTapDocToPlainText(pmDoc), text);
  assert.equal(pmDoc.textBetween(0, pmDoc.content.size, '\n', (node) => String(node.attrs.raw ?? '')), text);

  // Boundaries before & after chips and across paragraph newlines must round-trip cleanly.
  const boundaries = [0, 3, 20, 23, 24, 29, 32];
  for (const offset of boundaries) {
    const pmPos = plainOffsetToPmPos(pmDoc, offset);
    assert.equal(pmPosToPlainOffset(pmDoc, pmPos), offset, `Mismatch at plainOffset=${offset} (pmPos=${pmPos})`);
    assert.equal(plainOffsetToPmPos(docJson, offset), pmPos, `JSON vs PM mismatch at ${offset}`);
  }
});

test('ComposerRichEditor renders SSR-safe fallback without window and package.json uses modular TipTap without starter-kit', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { ComposerRichEditor }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/ComposerRichEditor.tsx'),
  ]);

  const html = renderToStaticMarkup(
    createElement(ComposerRichEditor, {
      value: 'hello /agent-first-docs',
      placeholder: '输入消息...',
      skills: SAMPLE_CTX.skills,
      mentionCandidates: SAMPLE_CTX.mentionCandidates,
      conversations: SAMPLE_CTX.conversations,
      onChange: () => undefined,
    }),
  );
  assert.match(html, /data-testid="composer-rich-editor-ssr"/);
  assert.match(html, /role="textbox"/);
  assert.match(html, /aria-multiline="true"/);
  assert.match(html, /hello \/agent-first-docs/);

  const pkg = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(pkg.dependencies['@tiptap/starter-kit'], undefined);
  for (const dep of [
    '@tiptap/core',
    '@tiptap/react',
    '@tiptap/pm',
    '@tiptap/extension-document',
    '@tiptap/extension-paragraph',
    '@tiptap/extension-text',
    '@tiptap/extension-hard-break',
    '@tiptap/extension-history',
    '@tiptap/extension-placeholder',
  ]) {
    assert.ok(pkg.dependencies[dep], `Missing modular TipTap dependency: ${dep}`);
  }
});

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (node: ts.Node) => {
    if (node !== fnNode && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node))) {
      return;
    }
    if (
      ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isForStatement(node) ||
      ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node) ||
      ts.isDoStatement(node) || ts.isCatchClause(node) ||
      (ts.isCaseClause(node)) ||
      (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
    ) {
      cc += 1;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

test('T180 Lane A owned files obey line budgets, function <= 50L, CC <= 10, zero backdrop-filter, and zero D7 leaks', () => {
  const fileLimits: Record<string, number> = {
    'src/features/composer/composerTokenCodec.ts': 350,
    'src/features/composer/ComposerChipNode.tsx': 220,
    'src/features/composer/ComposerRichEditor.tsx': 320,
    'src/features/composer/composerRichEditor.css': 160,
  };
  const d7Re = new RegExp(`/${'Users'}/[^/]+/`);

  for (const [rel, maxLines] of Object.entries(fileLimits)) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= maxLines, `${rel} has ${lineCount} lines (max ${maxLines})`);
    assert.equal(d7Re.test(content), false, `${rel} contains D7 absolute home path`);

    if (rel.endsWith('.css')) {
      assert.equal(/backdrop-filter/i.test(content), false, `${rel} must not use backdrop-filter`);
      continue;
    }

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const inspect = (node: ts.Node) => {
      assert.equal(ts.isEnumDeclaration(node), false, `${rel} must not contain TS enum`);
      assert.equal(ts.isParameterPropertyDeclaration(node, node.parent), false, `${rel} must not use parameter properties`);
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const len = end - start + 1;
        assert.ok(len <= 50, `${rel} function at line ${start + 1} has ${len} lines (> 50)`);
        const cc = computeCyclomaticComplexity(node);
        assert.ok(cc <= 10, `${rel} function at line ${start + 1} has CC=${cc} (> 10)`);
      }
      ts.forEachChild(node, inspect);
    };
    inspect(sf);
  }
});
