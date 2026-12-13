/**
 * Purpose: Unit tests for Cindy-style Toast exports/wiring and Cmd+K Command Palette model selectors/filters.
 * Context: Runs directly under Node >= 22.18 native type stripping without JSX or DOM dependencies.
 * Exports/Usage: Executed via `node --test tests/cindy-toast-cmdk.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, ../src/features/sidebar/sidebarShortcutsModel.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCommandPaletteEntries,
  filterCommandPaletteEntries,
  resolveHubTabForAction,
} from '../src/features/sidebar/sidebarShortcutsModel.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function makePartner(id: string, name: string, skills: string[] = []): RegisteredPartnerRecord {
  return {
    partnerId: id,
    name,
    description: `${name} 专精协作`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: ['read', 'write'],
    skills,
    mcpServers: [],
    runtimeEpochSha256: 'sha256-test',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function makeConversation(
  id: string,
  title: string,
  opts: { updatedAt: string; archivedAt?: string | null; trashedAt?: string | null; kind?: 'dm' | 'group' },
): ConversationRecord {
  return {
    id,
    kind: opts.kind ?? 'group',
    title,
    replyMode: 'all',
    cwd: '/workspace/mbot',
    keepAlive: true,
    members: [
      {
        conversationId: id,
        partnerId: 'p-arch',
        harness: 'agy',
        role: 'lead',
        position: 0,
        lastSeenSeq: 0,
      },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: opts.updatedAt,
    archivedAt: opts.archivedAt ?? null,
    trashedAt: opts.trashedAt ?? null,
  };
}

test('buildCommandPaletteEntries excludes trashed conversations, sorts active first, and includes partners + 8 actions', () => {
  const partners = [makePartner('p-arch', '架构师', ['system-design']), makePartner('p-qa', '测试官', ['vitest'])];
  const conversations = [
    makeConversation('c-old', '旧归档群', { updatedAt: '2026-12-02T10:00:00.000Z', archivedAt: '2026-12-02T12:00:00.000Z' }),
    makeConversation('c-trash', '回收站群', { updatedAt: '2026-12-03T10:00:00.000Z', trashedAt: '2026-12-03T11:00:00.000Z' }),
    makeConversation('c-cur', '当前主群', { updatedAt: '2026-12-01T10:00:00.000Z' }),
    makeConversation('c-new', '最新活跃群', { updatedAt: '2026-12-03T09:00:00.000Z' }),
  ];

  const entries = buildCommandPaletteEntries({ conversations, partners, activeConversationId: 'c-cur' });
  const convEntries = entries.filter((e) => e.section === 'conversations');
  assert.deepEqual(
    convEntries.map((e) => e.conversationId),
    ['c-new', 'c-cur', 'c-old'],
  );
  assert.equal(convEntries[1]?.badge, '当前');
  assert.equal(convEntries[2]?.badge, '已归档');
  assert.match(convEntries[0]?.subtitle ?? '', /架构师/);

  const partnerEntries = entries.filter((e) => e.section === 'partners');
  assert.equal(partnerEntries.length, 2);
  assert.equal(partnerEntries[0]?.partnerId, 'p-arch');

  const actionEntries = entries.filter((e) => e.section === 'actions');
  assert.equal(actionEntries.length, 8);
  assert.deepEqual(
    actionEntries.map((e) => e.actionId),
    [
      'new-group',
      'open-blackboard',
      'compact-and-learn',
      'hub-partners',
      'hub-capabilities',
      'hub-engines',
      'hub-routines',
      'hub-imports',
    ],
  );
});

test('filterCommandPaletteEntries supports empty caps, prefix modes (>, @, #), and ranked multi-term search', () => {
  const partners = Array.from({ length: 7 }, (_, i) => makePartner(`p-${i}`, `伙伴-${i}`, [`skill-${i}`]));
  const conversations = Array.from({ length: 9 }, (_, i) =>
    makeConversation(`c-${i}`, `群组-${i}`, { updatedAt: `2026-12-0${(i % 9) + 1}T00:00:00.000Z` }),
  );
  const entries = buildCommandPaletteEntries({ conversations, partners, activeConversationId: 'c-0' });

  const defaultItems = filterCommandPaletteEntries(entries, '');
  assert.equal(defaultItems.filter((e) => e.section === 'conversations').length, 6);
  assert.equal(defaultItems.filter((e) => e.section === 'partners').length, 5);
  assert.equal(defaultItems.filter((e) => e.section === 'actions').length, 8);

  const actionsOnly = filterCommandPaletteEntries(entries, '> blackboard');
  assert.ok(actionsOnly.length >= 2);
  assert.ok(actionsOnly.every((e) => e.section === 'actions'));

  const partnersOnly = filterCommandPaletteEntries(entries, '@ skill-6');
  assert.equal(partnersOnly.length, 1);
  assert.equal(partnersOnly[0]?.partnerId, 'p-6');

  const convsOnly = filterCommandPaletteEntries(entries, '# 群组-8');
  assert.equal(convsOnly.length, 1);
  assert.equal(convsOnly[0]?.conversationId, 'c-8');

  const hubMatches = filterCommandPaletteEntries(entries, 'capabilities');
  assert.equal(hubMatches[0]?.actionId, 'hub-capabilities');
});

test('resolveHubTabForAction maps all 5 Hub tab actions and returns null for non-hub actions', () => {
  assert.equal(resolveHubTabForAction('hub-partners'), 'partners');
  assert.equal(resolveHubTabForAction('hub-capabilities'), 'capabilities');
  assert.equal(resolveHubTabForAction('hub-engines'), 'engines');
  assert.equal(resolveHubTabForAction('hub-routines'), 'routines');
  assert.equal(resolveHubTabForAction('hub-imports'), 'imports');
  assert.equal(resolveHubTabForAction('new-group'), null);
  assert.equal(resolveHubTabForAction('open-blackboard'), null);
  assert.equal(resolveHubTabForAction('compact-and-learn'), null);
});

test('Toast and CommandPaletteDialog are exported, mounted in App.tsx, and adhere to <= 500 line budget', () => {
  const uiIndex = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/components/ui/index.ts'), 'utf8');
  assert.match(uiIndex, /\bshowToast\b/);
  assert.match(uiIndex, /\btoastStore\b/);
  assert.match(uiIndex, /from '\.\/Toast\.tsx'/);
  assert.match(uiIndex, /export\s*\{\s*ToastContainer\s*\}\s*from\s*'\.\/ToastContainer\.tsx'/);

  const appSource = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/App.tsx'), 'utf8');
  assert.match(appSource, /<CommandPaletteDialog\b/);
  assert.match(appSource, /<ToastContainer\s*\/>/);

  const toastCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/components/ui/toast.css'), 'utf8');
  const containerBlock = toastCss.match(/\.mbot-toast-container\s*\{[\s\S]*?\}/)?.[0] ?? '';
  assert.match(containerBlock, /top:\s*calc\(var\(--content-header-h,\s*46px\)\s*\+\s*10px\)/);
  assert.match(containerBlock, /right:\s*16px/);
  assert.match(containerBlock, /align-items:\s*flex-end/);

  const ownedFiles = [
    'src/components/ui/Toast.tsx',
    'src/components/ui/ToastContainer.tsx',
    'src/components/ui/toast.css',
    'src/components/ui/index.ts',
    'src/features/sidebar/CommandPaletteDialog.tsx',
    'src/features/sidebar/sidebarShortcutsModel.ts',
    'src/App.tsx',
  ];
  for (const rel of ownedFiles) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
  }
});
