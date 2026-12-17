import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { i18n } from '../src/i18n/index.ts';
import {
  HOME_WORKSPACE_FOLDERS_STORAGE_KEY,
  addHomeWorkspaceFolder,
  harvestWorkspaceOptions,
  loadHomeWorkspaceFolderPrefs,
  removeHomeWorkspaceFolder,
  resolveFallbackWorkspaceCwd,
  resolveInitialWorkspaceCwd,
  restoreHiddenWorkspaceFolders,
  saveHomeWorkspaceFolderPrefs,
  type HomeWorkspaceFolderPrefs,
} from '../src/features/home/homeModel.ts';
import type { ConversationRecord } from '../src/types/index.ts';

function makeConv(id: string, cwd: string): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: id,
    cwd,
    replyMode: 'all',
    keepAlive: true,
    members: [],
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
}

function makeMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { dump: Map<string, string> } {
  const dump = new Map<string, string>();
  return {
    dump,
    getItem: (k: string) => dump.get(k) ?? null,
    setItem: (k: string, v: string) => { dump.set(k, v); },
  };
}

describe('New conversation project folder add/remove/restore preferences', () => {
  it('adds custom folders, removes both custom and harvested folders, and falls back safely', () => {
    const convs = [makeConv('c1', '/workspace/alpha'), makeConv('c2', '/workspace/beta')];
    let prefs: HomeWorkspaceFolderPrefs = { savedCwds: [], hiddenCwds: [] };

    prefs = addHomeWorkspaceFolder(prefs, '/workspace/custom-one');
    let opts = harvestWorkspaceOptions(convs, null, '/workspace/custom-one', '/workspace/default-dir', prefs);
    assert.deepEqual(
      opts.map((o) => o.cwd),
      ['/workspace/default-dir', '/workspace/custom-one', '/workspace/alpha', '/workspace/beta'],
    );

    prefs = removeHomeWorkspaceFolder(prefs, '/workspace/custom-one');
    opts = harvestWorkspaceOptions(convs, null, '', '/workspace/default-dir', prefs);
    assert.equal(opts.some((o) => o.cwd === '/workspace/custom-one'), false);
    assert.equal(resolveFallbackWorkspaceCwd(opts), '/workspace/default-dir');

    prefs = removeHomeWorkspaceFolder(prefs, '/workspace/default-dir');
    prefs = removeHomeWorkspaceFolder(prefs, '/workspace/alpha');
    assert.equal(resolveInitialWorkspaceCwd(convs, null, '/workspace/default-dir', prefs), '/workspace/beta');
    opts = harvestWorkspaceOptions(convs, null, '/workspace/beta', '/workspace/default-dir', prefs);
    assert.deepEqual(opts.map((o) => o.cwd), ['/workspace/beta']);

    prefs = addHomeWorkspaceFolder(prefs, '/workspace/alpha');
    opts = harvestWorkspaceOptions(convs, null, '/workspace/alpha', '/workspace/default-dir', prefs);
    assert.equal(opts.some((o) => o.cwd === '/workspace/alpha'), true);

    prefs = restoreHiddenWorkspaceFolders(prefs);
    assert.equal(prefs.hiddenCwds.length, 0);
    opts = harvestWorkspaceOptions(convs, null, '/workspace/alpha', '/workspace/default-dir', prefs);
    assert.equal(opts.some((o) => o.cwd === '/workspace/default-dir'), true);
  });

  it('persists preferences to localStorage and tolerates corrupt JSON', () => {
    const storage = makeMemoryStorage();
    const prefs = removeHomeWorkspaceFolder(
      addHomeWorkspaceFolder({ savedCwds: [], hiddenCwds: [] }, '/workspace/gamma'),
      '/workspace/stale',
    );
    saveHomeWorkspaceFolderPrefs(prefs, storage);
    const loaded = loadHomeWorkspaceFolderPrefs(storage);
    assert.deepEqual(loaded, { savedCwds: ['/workspace/gamma'], hiddenCwds: ['/workspace/stale'] });

    storage.setItem(HOME_WORKSPACE_FOLDERS_STORAGE_KEY, '{broken-json');
    assert.deepEqual(loadHomeWorkspaceFolderPrefs(storage), { savedCwds: [], hiddenCwds: [] });
  });

  it('wires per-folder delete and hidden-folder restore controls in WorkspacePopover and NewCollaborationHome', () => {
    const popoverSrc = readFileSync(new URL('../src/features/home/HeroToolbarPopovers.tsx', import.meta.url), 'utf8');
    const homeSrc = readFileSync(new URL('../src/features/home/NewCollaborationHome.tsx', import.meta.url), 'utf8');
    const cssSrc = readFileSync(new URL('../src/features/home/homePopovers.css', import.meta.url), 'utf8');

    assert.match(popoverSrc, /data-testid="hero-workspace-remove-btn"/);
    assert.match(popoverSrc, /aria-label=\{t\('popover\.removeFolderAria', \{ name: opt\.basename \}\)\}/);
    assert.equal(i18n.t('home:popover.removeFolderAria', { name: 'demo' }), '移除项目文件夹 demo');
    assert.match(popoverSrc, /e\.stopPropagation\(\)/);
    assert.match(popoverSrc, /data-testid="hero-workspace-restore-btn"/);
    assert.match(homeSrc, /onAddCustomCwd=/);
    assert.match(homeSrc, /onRemoveCwd=\{workspace\.removeCwd\}/);
    assert.match(homeSrc, /onRestoreHidden=\{workspace\.restoreHiddenCwds\}/);
    assert.match(cssSrc, /\.mbot-hero-cwd-row__remove/);
    assert.doesNotMatch(cssSrc, /backdrop-filter/);
  });
});
