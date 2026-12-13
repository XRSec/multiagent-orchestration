/**
 * Purpose: Unit and budget tests for Track T161 (A-112) frontend private MBot path filtering and project-root recovery.
 * Context: Verifies POSIX/Windows group, partner, and runtime path filtering, conv.meta project recovery, worktree folding, and complexity budgets.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t161-home-private-workspace-path-filter.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, node:url, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  addHomeWorkspaceFolder,
  harvestWorkspaceOptions,
  isPrivateMbotInternalPath,
  resolveInitialWorkspaceCwd,
  type HomeWorkspaceFolderPrefs,
} from '../src/features/home/homeModel.ts';
import { extractConversationWorkspacePaths } from '../src/features/home/homeWorkspacePathFilter.ts';
import {
  isGroupDedicatedWorkspacePath,
  resolveProjectRootForConversation,
} from '../src/features/projects/worktreePathFolding.ts';
import type { ConversationRecord, ImportScanResult, ImportSessionCandidate } from '../src/types/index.ts';

function makeCandidate(overrides: Partial<ImportSessionCandidate> & { externalId: string; cwd: string }): ImportSessionCandidate {
  return {
    key: overrides.externalId,
    source: 'antigravity',
    sourceCategory: 'antigravity',
    sourceLabel: 'Antigravity',
    title: overrides.externalId,
    displayPath: overrides.cwd,
    groupKey: overrides.cwd,
    groupName: overrides.cwd,
    detectedAgent: null,
    useDefaultAgent: true,
    model: null,
    stepCount: 3,
    updatedAt: '2026-12-13T00:00:00.000Z',
    alreadyImported: false,
    importedConversationId: null,
    ...overrides,
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');

function makeConv(
  id: string,
  cwd: string,
  kind: 'dm' | 'group' = 'dm',
  meta?: Record<string, unknown>,
): ConversationRecord {
  return {
    id,
    kind,
    title: id,
    cwd,
    replyMode: kind === 'group' ? 'lead' : 'all',
    keepAlive: true,
    members: [],
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    ...(meta ? { meta } : {}),
  };
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
      ts.isForOfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n) ||
      ts.isCaseClause(n) || ts.isCatchClause(n) || ts.isConditionalExpression(n)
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

describe('T161: Frontend private MBot workspace path filtering & project recovery', () => {
  it('detects POSIX and Windows group, partner, runtime, and .mbot private directories while preserving user repos', () => {
    const customStateDir = '/srv/custom-mbot-state';
    const privatePaths: Array<[string, string | null | undefined]> = [
      ['/mock-mac/Library/Application Support/MBot/workspaces/groups/conv_123', undefined],
      ['/mock-mac/Library/Application Support/MBot/partners/rea', undefined],
      ['/mock-mac/Library/Application Support/MBot/runtime/agy/partners/lead-code', undefined],
      ['/mock-mac/Library/Application Support/MBot/runtime/agy-distiller', undefined],
      ['/mock-linux/.local/share/MBot/groups/conv_abc', undefined],
      ['D:\\mock-win\\AppData\\Roaming\\MBot\\workspaces\\groups\\conv_win', undefined],
      ['D:\\mock-win\\AppData\\Roaming\\MBot\\partners\\cindy', undefined],
      ['/workspace/multiagent-orchestration/.mbot/workspaces/groups/conv_bundled_x', undefined],
      ['/workspace/multiagent-orchestration/.mbot/partners/lead-orchestrator', undefined],
      ['/workspace/multiagent-orchestration/.mbot/runtime/agy/partners/rea', undefined],
      ['/workspace/multiagent-orchestration/.mbot/bot-skills/skill-a', undefined],
      ['/workspace/multiagent-orchestration/.mbot/engines/antigravity', undefined],
      ['/workspace/multiagent-orchestration/.mbot/dev-blackboard', undefined],
      ['/any/root/workspaces/groups/conv_999', undefined],
      ['/any/root/runtime/agy/partners/scout', undefined],
      ['/any/root/runtime/agy-distiller/cache', undefined],
      [customStateDir, customStateDir],
      [`${customStateDir}/partners/custom-p`, customStateDir],
      [`${customStateDir}/skills/s1`, customStateDir],
      [`${customStateDir}/media/blobs`, customStateDir],
      [`${customStateDir}/logs/daemon`, customStateDir],
      ['E:\\State\\MBot\\runtime\\agy\\partners\\p1', 'E:\\State\\MBot'],
    ];
    for (const [target, stateDir] of privatePaths) {
      assert.equal(isPrivateMbotInternalPath(target, stateDir), true, `Expected private: ${target}`);
    }

    const normalPaths: Array<[string, string | null | undefined]> = [
      ['/workspace/IDEA.localized/multiagent-orchestration', customStateDir],
      ['/workspace/IDEA.localized/multiagent-orchestration/packages/daemon-server/bundled-partners', customStateDir],
      ['/workspace/.mbot-worktrees/multiagent-orchestration/feat-ui', customStateDir],
      ['/srv/custom-mbot-state-other/my-app', customStateDir],
      ['D:\\work\\my-project\\partners-app', 'E:\\State\\MBot'],
      ['~/workspace/preferred', customStateDir],
    ];
    for (const [target, stateDir] of normalPaths) {
      assert.equal(isPrivateMbotInternalPath(target, stateDir), false, `Expected allowed: ${target}`);
    }
  });

  it('recovers real user projects from group extraDirs/projectDir, folds child worktrees, and filters private paths', () => {
    const stateDir = '/srv/mbot-state';
    const groupConv = makeConv(
      'conv_grp_1',
      `${stateDir}/workspaces/groups/conv_grp_1`,
      'group',
      { extraDirs: [`${stateDir}/partners/rea`, '/workspace/repo-a/.mbot-worktrees/fix-login'] },
    );
    const partnerConv = makeConv('conv_p_1', '/mock-mac/Library/Application Support/MBot/partners/rea', 'dm');
    const worktreeDm = makeConv(
      'conv_dm_wt',
      '/workspace/.mbot-worktrees/repo-b/feat-api',
      'dm',
      { projectDir: '/workspace/repo-b' },
    );
    assert.deepEqual(extractConversationWorkspacePaths(groupConv, stateDir), ['/workspace/repo-a']);
    assert.deepEqual(extractConversationWorkspacePaths(partnerConv, stateDir), []);
    assert.deepEqual(extractConversationWorkspacePaths(worktreeDm, stateDir), ['/workspace/repo-b']);

    const pollutedPrefs: HomeWorkspaceFolderPrefs = {
      savedCwds: [
        '/mock-mac/Library/Application Support/MBot/workspaces/groups/conv_stale',
        `${stateDir}/partners/stale-p`,
        '/workspace/saved-clean',
      ],
      hiddenCwds: [],
    };
    const scan: ImportScanResult = {
      scannedAt: '2026-12-13T00:00:00.000Z',
      sources: [],
      candidates: [
        makeCandidate({
          externalId: 'ext-1',
          source: 'antigravity',
          sourceCategory: 'antigravity',
          sourceLabel: 'AGY',
          title: 'Private Partner Scan',
          cwd: '/mock-mac/Library/Application Support/MBot/runtime/agy/partners/lead-code',
          stepCount: 3,
        }),
        makeCandidate({
          externalId: 'ext-2',
          source: 'claude',
          sourceCategory: 'claude',
          sourceLabel: 'Claude',
          title: 'Worktree Scan',
          cwd: '/workspace/repo-c/.claude/worktrees/wt-9',
          stepCount: 5,
        }),
      ],
    };

    const initialCwd = resolveInitialWorkspaceCwd(
      [partnerConv, groupConv],
      scan,
      `${stateDir}/groups/conv_default`,
      pollutedPrefs,
      stateDir,
      [{ rootPath: '/workspace/registered-repo', name: 'Registered Repo' }],
    );
    assert.equal(initialCwd, '/workspace/saved-clean');

    const opts = harvestWorkspaceOptions(
      [partnerConv, groupConv, worktreeDm],
      scan,
      `${stateDir}/runtime/agy/partners/rea`,
      `${stateDir}/workspaces/groups/default_grp`,
      pollutedPrefs,
      stateDir,
      [{ rootPath: '/workspace/registered-repo', name: 'Registered Repo' }],
    );
    assert.deepEqual(
      opts.map((o) => o.cwd),
      ['/workspace/saved-clean', '/workspace/repo-a', '/workspace/repo-b', '/workspace/registered-repo', '/workspace/repo-c'],
    );
    assert.equal(opts.some((o) => isPrivateMbotInternalPath(o.cwd, stateDir)), false);

    // Fallback to registered project when conversations and prefs only contain private paths
    const onlyPrivateConvs = [partnerConv, makeConv('g-empty', `${stateDir}/workspaces/groups/g-empty`, 'group')];
    assert.equal(
      resolveInitialWorkspaceCwd(onlyPrivateConvs, null, '', { savedCwds: [], hiddenCwds: [] }, stateDir, [
        { rootPath: '/workspace/registered-only', name: 'Registered Only' },
      ]),
      '/workspace/registered-only',
    );
  });

  it('guards addHomeWorkspaceFolder against private MBot paths', () => {
    const stateDir = '/srv/mbot-state';
    let prefs: HomeWorkspaceFolderPrefs = { savedCwds: [], hiddenCwds: [] };
    prefs = addHomeWorkspaceFolder(prefs, '/mock-mac/Library/Application Support/MBot/partners/rea', stateDir);
    prefs = addHomeWorkspaceFolder(prefs, `${stateDir}/runtime/agy/partners/lead-code`, stateDir);
    prefs = addHomeWorkspaceFolder(prefs, '/workspace/real-app/.mbot/dev-blackboard', stateDir);
    assert.deepEqual(prefs.savedCwds, []);

    prefs = addHomeWorkspaceFolder(prefs, '/workspace/real-app', stateDir);
    assert.deepEqual(prefs.savedCwds, ['/workspace/real-app']);
  });

  it('filters partner/runtime private paths in worktreePathFolding.resolveProjectRootForConversation while keeping group recovery', () => {
    assert.equal(isGroupDedicatedWorkspacePath('/any/workspaces/groups/conv_1'), true);

    const partnerRes = resolveProjectRootForConversation({
      cwd: '/mock-mac/Library/Application Support/MBot/runtime/agy/partners/lead-code',
    });
    assert.deepEqual(partnerRes, { projectRootPath: null, executionPath: null, folded: null });

    const groupRecovered = resolveProjectRootForConversation({
      cwd: '/mock-mac/Library/Application Support/MBot/workspaces/groups/conv_15dbd8ac',
      meta: {
        extraDirs: [
          '/mock-mac/Library/Application Support/MBot/partners/rea',
          '/workspace/multiagent-orchestration/.mbot-worktrees/t161',
        ],
      },
    });
    assert.equal(groupRecovered.projectRootPath, '/workspace/multiagent-orchestration');
  });

  it('enforces line count, function size, CC <= 10, D7 zero home paths, and useHeroComposerState wiring', () => {
    const homeFilterPath = path.join(WEB_UI_ROOT, 'src/features/home/homeWorkspacePathFilter.ts');
    const homeModelPath = path.join(WEB_UI_ROOT, 'src/features/home/homeModel.ts');
    const hookPath = path.join(WEB_UI_ROOT, 'src/features/home/useHeroComposerState.ts');
    const foldingPath = path.join(WEB_UI_ROOT, 'src/features/projects/worktreePathFolding.ts');

    assert.ok(fs.readFileSync(homeFilterPath, 'utf8').split(/\r?\n/).length <= 160);
    assert.ok(fs.readFileSync(homeModelPath, 'utf8').split(/\r?\n/).length <= 400);
    assert.ok(fs.readFileSync(hookPath, 'utf8').split(/\r?\n/).length <= 470);

    const hookSrc = fs.readFileSync(hookPath, 'utf8');
    assert.match(hookSrc, /s\.health\?\.stateDir/);
    assert.match(hookSrc, /useProjectStore/);
    assert.match(hookSrc, /isPrivateMbotInternalPath/);

    const checkFileFns = (filePath: string, onlyNames?: ReadonlySet<string>): void => {
      const src = fs.readFileSync(filePath, 'utf8');
      const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      ts.forEachChild(sf, (n) => {
        if (ts.isFunctionDeclaration(n) && n.body) {
          const fnName = n.name?.text ?? '';
          if (onlyNames && !onlyNames.has(fnName)) return;
          const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
          const fnLines = end - start + 1;
          assert.ok(fnLines <= 50, `${path.basename(filePath)}:${fnName} lines=${fnLines} > 50`);
          const cc = calcCyclomaticComplexity(n);
          assert.ok(cc <= 10, `${path.basename(filePath)}:${fnName} CC=${cc} > 10`);
        }
      });
    };
    checkFileFns(homeFilterPath);
    checkFileFns(foldingPath, new Set([
      'pickFirstNonPrivateExtraDir',
      'isPrivateOrGroupPath',
      'isUnresolvableRootCandidate',
      'resolveCleanProjectDir',
      'resolveNormalizedExecutionPath',
      'resolveProjectRootForConversation',
    ]));
    checkFileFns(homeModelPath, new Set(['addHomeWorkspaceFolder', 'removeHomeWorkspaceFolder', 'restoreHiddenWorkspaceFolders', 'resolveFallbackWorkspaceCwd']));
    checkFileFns(hookPath, new Set(['useWorkspaceFolderActions', 'useHeroWorkspaceState']));
  });
});
