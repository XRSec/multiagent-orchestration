/**
 * Purpose: Pure browser-safe private MBot path filter and workspace option harvesting helpers for NewCollaborationHome.
 * Context: Prevents internal group, partner, and runtime state directories from leaking into home workspace pickers while recovering bound user project roots.
 * Exports/Usage: Export isPrivateMbotInternalPath, extractFolderBasename, extractConversationWorkspacePaths, resolveInitialWorkspaceCwd, harvestWorkspaceOptions, and WorkspaceOption types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zero Node built-ins, ../../types/index.ts, ../projects/worktreePathFolding.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ConversationRecord, ImportScanResult } from '../../types/index.ts';
import { foldWorktreePath } from '../projects/worktreePathFolding.ts';

export interface WorkspaceOption { cwd: string; basename: string; sourceHint: string; }
export interface WorkspaceProjectRef { readonly rootPath: string; readonly name?: string; }
export interface HomeWorkspaceFolderPrefs { readonly savedCwds: readonly string[]; readonly hiddenCwds: readonly string[]; }

const STATE_PRIVATE_SUBDIRS = new Set([
  'workspaces', 'groups', 'partners', 'runtime', 'bot-skills', 'skills', 'engines', 'media', 'logs',
]);
const PRIVATE_MBOT_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:Application Support\/MBot|AppData\/Roaming\/MBot|\.local\/share\/MBot)(?:\/|$)/i,
  /(?:^|\/)\.mbot\/(?:workspaces|groups|partners|runtime|bot-skills|engines|dev-blackboard)(?:\/|$)/i,
  /(?:^|\/)workspaces\/groups(?:\/|$)/i,
  /(?:^|\/)runtime\/agy\/partners(?:\/|$)/i,
  /(?:^|\/)runtime\/agy-distiller(?:\/|$)/i,
];

function toSlashPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/');
  if (normalized.length <= 1 || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, '');
}

function matchesStateDirPrivatePath(cleanPath: string, stateDir?: string | null): boolean {
  const cleanState = stateDir ? toSlashPath(stateDir) : '';
  if (!cleanState) return false;
  const ci = /^[A-Za-z]:|^\/\//.test(cleanPath) || /^[A-Za-z]:|^\/\//.test(cleanState);
  const target = ci ? cleanPath.toLowerCase() : cleanPath;
  const base = ci ? cleanState.toLowerCase() : cleanState;
  if (target === base) return true;
  const prefix = base.endsWith('/') ? base : `${base}/`;
  if (!target.startsWith(prefix)) return false;
  const firstSeg = target.slice(prefix.length).split('/')[0] ?? '';
  return STATE_PRIVATE_SUBDIRS.has(firstSeg.toLowerCase());
}

/** Returns true when a workspace candidate belongs to MBot internal group/partner/runtime state directories. */
export function isPrivateMbotInternalPath(rawPath: string, stateDir?: string | null): boolean {
  const clean = toSlashPath(rawPath);
  if (!clean) return false;
  if (matchesStateDirPrivatePath(clean, stateDir)) return true;
  return PRIVATE_MBOT_PATH_PATTERNS.some((re) => re.test(clean));
}

/** Extracts a crisp folder basename from POSIX or Windows workspace paths. */
export function extractFolderBasename(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === '.') return i18n.t('home:workspace.currentDirLabel');
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '/';
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function resolveCleanWorkspacePath(rawPath: string | undefined, stateDir: string | null | undefined, foldWorktree: boolean): string | null {
  const trimmed = rawPath?.trim() ?? '';
  if (!trimmed || trimmed === '.' || trimmed === 'default') return null;
  if (isPrivateMbotInternalPath(trimmed, stateDir)) return null;
  if (!foldWorktree) return trimmed;
  const folded = foldWorktreePath(trimmed);
  const candidate = folded ? folded.baseRepoPath : trimmed;
  return isPrivateMbotInternalPath(candidate, stateDir) ? null : candidate;
}

/** Extracts non-private projectDir, extraDirs, and cwd from a conversation, folding child worktrees to baseRepoPath. */
export function extractConversationWorkspacePaths(conv: ConversationRecord, stateDir?: string | null): string[] {
  const rawExtras = Array.isArray(conv.meta?.extraDirs) ? conv.meta.extraDirs : [];
  const rawCandidates: Array<string | undefined> = [
    typeof conv.meta?.projectDir === 'string' ? conv.meta.projectDir : undefined,
    ...rawExtras.map((entry) => (typeof entry === 'string' ? entry : undefined)),
    conv.cwd,
  ];
  const out: string[] = [];
  for (const raw of rawCandidates) {
    const clean = resolveCleanWorkspacePath(raw, stateDir, true);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function buildHiddenCwdSet(prefs?: HomeWorkspaceFolderPrefs): Set<string> {
  return new Set((prefs?.hiddenCwds ?? []).map((item) => item.trim()).filter(Boolean));
}

/** Picks initial default workspace cwd prioritizing settings.defaultCwd, saved folders, conversations, projects, or local scans. */
export function resolveInitialWorkspaceCwd(
  conversations: readonly ConversationRecord[],
  importScan: ImportScanResult | null,
  preferredDefaultCwd?: string,
  prefs?: HomeWorkspaceFolderPrefs,
  stateDir?: string | null,
  projects?: readonly WorkspaceProjectRef[],
): string {
  const hidden = buildHiddenCwdSet(prefs);
  const candidates: Array<string | null> = [
    resolveCleanWorkspacePath(preferredDefaultCwd, stateDir, false),
    ...(prefs?.savedCwds ?? []).map((saved) => resolveCleanWorkspacePath(saved, stateDir, false)),
    ...conversations.flatMap((conv) => extractConversationWorkspacePaths(conv, stateDir)),
    ...(projects ?? []).map((proj) => resolveCleanWorkspacePath(proj.rootPath, stateDir, true)),
    ...(importScan?.candidates ?? []).map((cand) => resolveCleanWorkspacePath(cand.cwd, stateDir, true)),
  ];
  return candidates.find((cwd): cwd is string => Boolean(cwd && !hidden.has(cwd))) ?? '.';
}

function appendOption(options: WorkspaceOption[], seen: Set<string>, hidden: ReadonlySet<string>, clean: string | null, sourceHint: string, nameOverride?: string): void {
  if (!clean || seen.has(clean) || hidden.has(clean)) return;
  seen.add(clean);
  options.push({ cwd: clean, basename: nameOverride?.trim() || extractFolderBasename(clean), sourceHint });
}

function appendRecoveredOptions(
  options: WorkspaceOption[], seen: Set<string>, hidden: ReadonlySet<string>,
  conversations: readonly ConversationRecord[], projects: readonly WorkspaceProjectRef[] | undefined,
  importScan: ImportScanResult | null, stateDir: string | null | undefined,
): void {
  for (const conv of conversations) {
    for (const recovered of extractConversationWorkspacePaths(conv, stateDir)) appendOption(options, seen, hidden, recovered, i18n.t('home:workspace.sourceHint.recentConversation'));
  }
  for (const proj of projects ?? []) appendOption(options, seen, hidden, resolveCleanWorkspacePath(proj.rootPath, stateDir, true), i18n.t('home:workspace.sourceHint.registeredProject'), proj.name);
  for (const cand of importScan?.candidates ?? []) {
    appendOption(options, seen, hidden, resolveCleanWorkspacePath(cand.cwd, stateDir, true), cand.sourceLabel || i18n.t('home:workspace.sourceHint.localScan'));
  }
}

/** Harvests deduplicated non-private workspace cwd options from settings, saved folders, conversations, projects, and scans. */
export function harvestWorkspaceOptions(
  conversations: readonly ConversationRecord[],
  importScan: ImportScanResult | null,
  activeCwd: string,
  defaultCwd?: string,
  prefs?: HomeWorkspaceFolderPrefs,
  stateDir?: string | null,
  projects?: readonly WorkspaceProjectRef[],
): WorkspaceOption[] {
  const hidden = buildHiddenCwdSet(prefs);
  const seen = new Set<string>();
  const options: WorkspaceOption[] = [];
  appendOption(options, seen, hidden, resolveCleanWorkspacePath(defaultCwd, stateDir, false), i18n.t('home:workspace.sourceHint.defaultDir'));
  for (const saved of prefs?.savedCwds ?? []) appendOption(options, seen, hidden, resolveCleanWorkspacePath(saved, stateDir, false), i18n.t('home:workspace.sourceHint.customDir'));
  appendRecoveredOptions(options, seen, hidden, conversations, projects, importScan, stateDir);
  appendOption(options, seen, hidden, resolveCleanWorkspacePath(activeCwd, stateDir, false), i18n.t('home:workspace.sourceHint.customPath'));
  if (options.length === 0) options.push({ cwd: '.', basename: extractFolderBasename('.'), sourceHint: i18n.t('home:workspace.sourceHint.fallbackDir') });
  return options;
}
