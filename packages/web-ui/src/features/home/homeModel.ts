/**
 * Purpose: Pure DOM-free selectors and builders for NewCollaborationHome, HeroComposer, and RecentLocalSessionsStrip.
 * Context: Resolves default partner/group members, workspace cwd options, launch identity pills, and quick-relay candidates.
 * Exports/Usage: Import pure home helpers and types from './homeModel.ts' or './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../../types/index.ts.
 */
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

const KEY_SESSION_PREFIXES = ['b72a43f6', '7514d656'] as const;

export interface WorkspaceOption {
  cwd: string;
  basename: string;
  sourceHint: string;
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

/** Extracts a crisp folder basename from POSIX or Windows workspace paths. */
export function extractFolderBasename(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === '.') return '当前工作目录';
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '/';
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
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
        description: '默认全能协作伙伴',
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
}

export interface HeroSubmissionSpec {
  readonly activeEngine: HarnessId;
  readonly members: CreateConversationMemberInput[];
  readonly modelOverride: string | null;
  readonly effortLevel: EffortLevel;
  readonly ultracode: boolean;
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

/** Picks initial default workspace cwd prioritizing settings.defaultCwd, then recent conversations or scanned local sessions. */
export function resolveInitialWorkspaceCwd(
  conversations: readonly ConversationRecord[],
  importScan: ImportScanResult | null,
  preferredDefaultCwd?: string,
): string {
  const configured = preferredDefaultCwd?.trim();
  if (configured && configured !== '.') return configured;
  for (const conv of conversations) {
    if (conv.cwd && conv.cwd.trim() && conv.cwd.trim() !== '.') return conv.cwd.trim();
  }
  for (const cand of importScan?.candidates ?? []) {
    if (cand.cwd && cand.cwd.trim() && cand.cwd.trim() !== '.') return cand.cwd.trim();
  }
  return configured || conversations[0]?.cwd?.trim() || importScan?.candidates[0]?.cwd?.trim() || '.';
}

/** Harvests deduplicated workspace cwd options from settings.defaultCwd, active conversations, and import scan candidates. */
export function harvestWorkspaceOptions(
  conversations: readonly ConversationRecord[],
  importScan: ImportScanResult | null,
  activeCwd: string,
  defaultCwd?: string,
): WorkspaceOption[] {
  const seen = new Set<string>();
  const options: WorkspaceOption[] = [];
  const pushOption = (rawCwd: string, sourceHint: string) => {
    const clean = rawCwd.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    options.push({ cwd: clean, basename: extractFolderBasename(clean), sourceHint });
  };

  if (defaultCwd?.trim()) pushOption(defaultCwd, '默认工作目录');
  for (const conv of conversations) pushOption(conv.cwd, '最近会话');
  for (const cand of importScan?.candidates ?? []) pushOption(cand.cwd, cand.sourceLabel || '本机扫描');
  if (activeCwd.trim()) pushOption(activeCwd, '自定义路径');
  if (options.length === 0) pushOption('.', '默认目录');
  return options;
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
    stepLabel: c.stepCount > 0 ? `${c.stepCount} 步` : '本机记录',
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
      label: '架构边界与风险评审',
      prompt: hasGroup
        ? '@all 请结合当前工作区代码结构评审模块职责边界、潜在耦合风险，并给出分步演进建议。'
        : '请结合当前工作区代码结构评审模块职责边界、潜在耦合风险，并给出分步演进建议。',
      presetMode: hasGroup ? 'group' : 'dm',
      partnerIds: hasGroup ? groupIds : dmIds,
    },
    {
      id: 'bug-root-cause',
      label: '缺陷根因定位与修复',
      prompt: '请排查当前仓库最近一次异常或测试失败的根因，给出最小修复方案并运行验证门禁。',
      presetMode: 'dm',
      partnerIds: dmIds,
    },
    {
      id: 'dag-orchestration',
      label: '多伙伴 DAG 拆解协同',
      prompt: hasGroup
        ? '@all 请将当前需求拆解为并行子任务，明确主控与专家伙伴分工，并在实现后执行零信任交叉验证。'
        : '请将当前需求拆解为清晰的子步骤，逐步完成实现并运行全量验证门禁。',
      presetMode: hasGroup ? 'group' : 'dm',
      partnerIds: hasGroup ? groupIds : dmIds,
    },
    {
      id: 'code-gate-audit',
      label: '类型安全与门禁走查',
      prompt: '请走查当前工作区最近变更的类型契约、边界条件与函数复杂度，并执行构建与单测门禁。',
      presetMode: 'dm',
      partnerIds: dmIds,
    },
  ];
}
