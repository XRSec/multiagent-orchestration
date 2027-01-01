/**
 * Purpose: Pure DOM-free selectors and builders for NewCollaborationHome, HeroComposer, and RecentLocalSessionsStrip.
 * Context: Resolves default partner/group members, workspace cwd options, launch identity pills, and quick-relay candidates.
 * Exports/Usage: Import pure home helpers and types from './homeModel.ts' or './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  ConversationRecord,
  CreateConversationMemberInput,
  EffortLevel,
  HarnessId,
  ImportScanResult,
  ImportSessionCandidate,
  RegisteredPartnerRecord,
} from '../../types/index.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import {
  extractConversationWorkspacePaths,
  extractFolderBasename,
  harvestWorkspaceOptions,
  isPrivateMbotInternalPath,
  resolveInitialWorkspaceCwd,
  type HomeWorkspaceFolderPrefs,
  type WorkspaceOption,
  type WorkspaceProjectRef,
} from './homeWorkspacePathFilter.ts';

export {
  extractConversationWorkspacePaths, extractFolderBasename, harvestWorkspaceOptions,
  isPrivateMbotInternalPath, resolveInitialWorkspaceCwd,
  type HomeWorkspaceFolderPrefs, type WorkspaceOption, type WorkspaceProjectRef,
} from './homeWorkspacePathFilter.ts';

const KEY_SESSION_PREFIXES = ['b72a43f6', '7514d656'] as const;

export const HOME_WORKSPACE_FOLDERS_STORAGE_KEY = 'mbot.homeWorkspaceFolders.v1';

const EMPTY_WORKSPACE_PREFS: HomeWorkspaceFolderPrefs = { savedCwds: [], hiddenCwds: [] };

function normalizeFolderList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean === '.' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function getBrowserLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadHomeWorkspaceFolderPrefs(
  storage: Pick<Storage, 'getItem'> | null = getBrowserLocalStorage(),
): HomeWorkspaceFolderPrefs {
  if (!storage) return EMPTY_WORKSPACE_PREFS;
  try {
    const raw = storage.getItem(HOME_WORKSPACE_FOLDERS_STORAGE_KEY);
    if (!raw) return EMPTY_WORKSPACE_PREFS;
    const parsed = JSON.parse(raw) as { savedCwds?: unknown; hiddenCwds?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return EMPTY_WORKSPACE_PREFS;
    return {
      savedCwds: normalizeFolderList(parsed.savedCwds),
      hiddenCwds: normalizeFolderList(parsed.hiddenCwds),
    };
  } catch {
    return EMPTY_WORKSPACE_PREFS;
  }
}

export function saveHomeWorkspaceFolderPrefs(
  prefs: HomeWorkspaceFolderPrefs,
  storage: Pick<Storage, 'setItem'> | null = getBrowserLocalStorage(),
): void {
  if (!storage) return;
  try {
    const payload: HomeWorkspaceFolderPrefs = {
      savedCwds: normalizeFolderList(prefs.savedCwds),
      hiddenCwds: normalizeFolderList(prefs.hiddenCwds),
    };
    storage.setItem(HOME_WORKSPACE_FOLDERS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota or storage security restrictions in private browsing modes.
  }
}

export function addHomeWorkspaceFolder(prefs: HomeWorkspaceFolderPrefs, rawCwd: string, stateDir?: string | null): HomeWorkspaceFolderPrefs {
  const clean = rawCwd.trim();
  if (!clean || clean === '.' || isPrivateMbotInternalPath(clean, stateDir)) return prefs;
  return {
    savedCwds: normalizeFolderList([clean, ...prefs.savedCwds]),
    hiddenCwds: prefs.hiddenCwds.filter((item) => item.trim() !== clean),
  };
}

export function removeHomeWorkspaceFolder(prefs: HomeWorkspaceFolderPrefs, rawCwd: string): HomeWorkspaceFolderPrefs {
  const clean = rawCwd.trim();
  if (!clean || clean === '.') return prefs;
  return {
    savedCwds: prefs.savedCwds.filter((item) => item.trim() !== clean),
    hiddenCwds: normalizeFolderList([...prefs.hiddenCwds, clean]),
  };
}

export function restoreHiddenWorkspaceFolders(prefs: HomeWorkspaceFolderPrefs): HomeWorkspaceFolderPrefs {
  return { savedCwds: [...prefs.savedCwds], hiddenCwds: [] };
}

export function resolveFallbackWorkspaceCwd(remainingOptions: readonly WorkspaceOption[]): string {
  return remainingOptions[0]?.cwd ?? '.';
}

export interface HeroLaunchSummary {
  harness: HarnessId;
  pillLabel: string;
  agentBadge: string;
  modelBadge: string;
}

export interface CandidateLaunchBadges {
  sourceBadge: string;
  shortId: string;
  identityLabel: string;
  modelLabel: string | null;
  stepLabel: string;
}

export interface StarterSuggestion {
  id: string;
  label: string;
  prompt: string;
  presetMode: 'dm' | 'group';
  partnerIds: string[];
}

const DEFAULT_PARTNER_ALIASES = new Set(['default', 'default-agy', 'default-claude']);

function isDefaultPartnerAlias(partnerId: string | null | undefined): boolean {
  return Boolean(partnerId && DEFAULT_PARTNER_ALIASES.has(partnerId.trim()));
}

export function normalizePartnerId(partnerId: string): string {
  const clean = partnerId.trim();
  return isDefaultPartnerAlias(clean) ? 'default' : clean;
}

/** Builds unified hero partner list with sole default agent MBot (@default) at top, followed by custom partners. */
export function buildSelectableHeroPartners(
  partners: readonly RegisteredPartnerRecord[],
  defaultHarness: HarnessId = 'agy',
): RegisteredPartnerRecord[] {
  const selectablePartners = filterSelectablePartners(partners);
  const preferredLegacyId = defaultHarness === 'claude-code' ? 'default-claude' : 'default-agy';
  const canonical =
    selectablePartners.find((p) => p.partnerId === 'default') ??
    selectablePartners.find((p) => p.partnerId === preferredLegacyId) ??
    selectablePartners.find((p) => isDefaultPartnerAlias(p.partnerId)) ??
    selectablePartners.find((p) => p.useDefaultAgent === true);

  const mbotPartner: RegisteredPartnerRecord = canonical
    ? { ...canonical, partnerId: 'default', name: 'MBot', useDefaultAgent: true, builtIn: true }
    : {
        partnerId: 'default',
        name: 'MBot',
        description: i18n.t('home:model.defaultPartnerDesc'),
        defaultHarness,
        modelTier: 'inherit',
        allowedTools: [],
        skills: [],
        mcpServers: [],
        runtimeEpochSha256: 'builtin-mbot',
        updatedAt: '',
        useDefaultAgent: true,
        builtIn: true,
        readOnly: false,
        sourceOrigin: 'builtin',
        mainAgent: true,
        subagent: true,
      };

  const customPartners = selectablePartners.filter(
    (p) => p.mainAgent !== false && !isDefaultPartnerAlias(p.partnerId) && !p.useDefaultAgent,
  );
  return [mbotPartner, ...customPartners];
}

/** Selects canonical `default` (MBot) when available or historical default aliases exist, else first registered partner. */
export function resolveDefaultPartnerIds(
  partners: readonly RegisteredPartnerRecord[],
): string[] {
  const selectable = filterSelectablePartners(partners);
  if (selectable.length === 0) return [];
  if (selectable.some((p) => isDefaultPartnerAlias(p.partnerId))) return ['default'];
  const explicitDefault = selectable.find((p) => p.useDefaultAgent === true);
  if (explicitDefault) return [explicitDefault.partnerId];
  return [selectable[0].partnerId];
}

/** Preserves valid selected partner IDs in order, normalizing legacy default aliases to `default` (MBot). */
export function reconcileSelectedPartnerIds(
  currentIds: readonly string[],
  partners: readonly RegisteredPartnerRecord[],
): string[] {
  const selectable = filterSelectablePartners(partners);
  if (selectable.length === 0) return [];
  const available = new Set(selectable.map((p) => normalizePartnerId(p.partnerId)));
  const valid = Array.from(
    new Set(
      currentIds
        .map((id) => normalizePartnerId(id))
        .filter((id) => available.has(id)),
    ),
  );
  return valid.length > 0 ? valid : resolveDefaultPartnerIds(selectable);
}

/** Builds ordered CreateConversationMemberInput items with lead first and specialists following. */
export function buildHeroConversationMembers(
  selectedPartnerIds: readonly string[],
  partners: readonly RegisteredPartnerRecord[],
  leadHarnessOverride?: HarnessId | null,
): CreateConversationMemberInput[] {
  const byId = new Map<string, RegisteredPartnerRecord>();
  for (const p of partners) {
    const norm = normalizePartnerId(p.partnerId);
    if (!byId.has(norm) || p.partnerId === 'default') byId.set(norm, p);
  }
  const targetIds = selectedPartnerIds.length > 0 ? selectedPartnerIds : ['default'];
  return targetIds.map((rawId, idx) => {
    const partnerId = normalizePartnerId(rawId);
    const partner = byId.get(partnerId);
    const harness = idx === 0 && leadHarnessOverride ? leadHarnessOverride : partner?.defaultHarness;
    return {
      partnerId,
      ...(harness ? { harness } : {}),
      role: idx === 0 ? 'lead' : 'specialist',
    };
  });
}

export interface HeroSubmissionSpecInput {
  readonly engineOverride: HarnessId | null;
  readonly selectedPartnerIds: readonly string[];
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly defaultHarness: HarnessId;
  readonly modelOverride: string | null;
  readonly effortLevel: EffortLevel;
  readonly ultracode: boolean;
  readonly fastMode?: boolean;
}

export interface HeroSubmissionSpec {
  readonly activeEngine: HarnessId;
  readonly members: CreateConversationMemberInput[];
  readonly modelOverride: string | null;
  readonly effortLevel: EffortLevel;
  readonly ultracode: boolean;
  readonly fastMode?: boolean;
}

/** Resolves effective engine, member harnesses, and optional modelOverride unified on MBot + custom partners. */
export function resolveHeroSubmissionSpec(input: HeroSubmissionSpecInput): HeroSubmissionSpec {
  const cleanModel = input.modelOverride?.trim() ? input.modelOverride.trim() : null;
  const normalizedIds = (input.selectedPartnerIds.length > 0 ? input.selectedPartnerIds : ['default']).map(
    normalizePartnerId,
  );
  const leadPartner =
    input.partners.find((p) => p.partnerId === normalizedIds[0]) ??
    input.partners.find((p) => normalizePartnerId(p.partnerId) === normalizedIds[0]);
  const activeEngine: HarnessId = input.engineOverride ?? leadPartner?.defaultHarness ?? input.defaultHarness;
  const members = buildHeroConversationMembers(normalizedIds, input.partners, activeEngine);
  return {
    activeEngine,
    members,
    modelOverride: cleanModel,
    effortLevel: input.effortLevel,
    ultracode: activeEngine === 'claude-code' ? Boolean(input.ultracode) : false,
    ...(input.fastMode !== undefined ? { fastMode: activeEngine === 'claude-code' ? Boolean(input.fastMode) : false } : {}),
  };
}

/** Computes the Hero toolbar engine & launch identity summary for the lead partner. */
export function resolveHeroLaunchSummary(
  leadPartner: RegisteredPartnerRecord | undefined,
  overrideHarness?: HarnessId | null,
): HeroLaunchSummary {
  const harness: HarnessId = overrideHarness ?? leadPartner?.defaultHarness ?? 'agy';
  const isDefault =
    !leadPartner || Boolean(leadPartner.useDefaultAgent || isDefaultPartnerAlias(leadPartner.partnerId));
  const slug = leadPartner?.agentSlug?.trim() || leadPartner?.partnerId || 'default';
  const modelBadge = leadPartner?.model?.trim() || leadPartner?.modelTier || 'inherit';
  const agentBadge = isDefault ? 'MBot' : `--agent ${slug}`;
  const engineLabel = harness === 'claude-code' ? 'Claude Code' : 'Antigravity';
  return { harness, pillLabel: `${engineLabel} · ${agentBadge}`, agentBadge, modelBadge };
}

function scoreRelayCandidate(c: ImportSessionCandidate): number {
  const idLower = c.externalId.toLowerCase();
  const isKeySession = KEY_SESSION_PREFIXES.some((prefix) => idLower.startsWith(prefix));
  let score = 0;
  if (isKeySession) score += 1000;
  if (!c.alreadyImported) score += 250;
  if (c.stepCount > 0) score += Math.min(c.stepCount, 120);
  return score;
}

/** Selects top 3-4 quick-relay candidates prioritizing key local transcripts and un-imported sessions. */
export function pickQuickRelayCandidates(
  importScan: ImportScanResult | null,
  limit = 4,
): ImportSessionCandidate[] {
  const list = importScan?.candidates ?? [];
  if (list.length === 0 || limit <= 0) return [];
  return [...list]
    .sort((a, b) => {
      const diff = scoreRelayCandidate(b) - scoreRelayCandidate(a);
      if (diff !== 0) return diff;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, limit);
}

/** Formats crisp non-wrapping launch identity badges for a quick-relay local session card. */
export function formatCandidateLaunchBadges(c: ImportSessionCandidate): CandidateLaunchBadges {
  const isClaude = c.sourceCategory === 'claude' || c.source === 'claude' || c.source === 'claude-code';
  const sourceBadge = isClaude
    ? 'Claude'
    : c.variantLabel
      ? `Antigravity · ${c.variantLabel}`
      : 'Antigravity';
  const identityLabel = isClaude
    ? 'Claude Code'
    : c.useDefaultAgent || !c.detectedAgent
      ? 'Default Agent'
      : `--agent ${c.detectedAgent}`;
  return {
    sourceBadge,
    shortId: c.externalId.slice(0, 8),
    identityLabel,
    modelLabel: c.model?.trim() || null,
    stepLabel: c.stepCount > 0 ? i18n.t('home:model.stepCount', { count: c.stepCount }) : i18n.t('home:model.localRecord'),
  };
}

/** Builds 4 concise 1-line starter prompts supporting DM deep work and @ multi-partner orchestration. */
export function buildStarterSuggestions(
  partners: readonly RegisteredPartnerRecord[],
): StarterSuggestion[] {
  const dmIds = resolveDefaultPartnerIds(partners);
  const groupIds = partners.slice(0, Math.min(3, partners.length)).map((p) => p.partnerId);
  const hasGroup = groupIds.length >= 2;

  return [
    {
      id: 'arch-review',
      label: i18n.t('home:starters.archReview.label'),
      prompt: i18n.t(hasGroup ? 'home:starters.archReview.promptGroup' : 'home:starters.archReview.promptDm'),
      presetMode: hasGroup ? 'group' : 'dm',
      partnerIds: hasGroup ? groupIds : dmIds,
    },
    {
      id: 'bug-root-cause',
      label: i18n.t('home:starters.bugRootCause.label'),
      prompt: i18n.t('home:starters.bugRootCause.prompt'),
      presetMode: 'dm',
      partnerIds: dmIds,
    },
    {
      id: 'dag-orchestration',
      label: i18n.t('home:starters.dagOrchestration.label'),
      prompt: i18n.t(hasGroup ? 'home:starters.dagOrchestration.promptGroup' : 'home:starters.dagOrchestration.promptDm'),
      presetMode: hasGroup ? 'group' : 'dm',
      partnerIds: hasGroup ? groupIds : dmIds,
    },
    {
      id: 'code-gate-audit',
      label: i18n.t('home:starters.codeGateAudit.label'),
      prompt: i18n.t('home:starters.codeGateAudit.prompt'),
      presetMode: 'dm',
      partnerIds: dmIds,
    },
  ];
}
