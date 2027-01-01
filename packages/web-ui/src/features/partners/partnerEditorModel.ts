/**
 * Purpose: Pure DOM-free form state, validation, and PartnerDetailRecord <-> UpsertPartnerInput mappers.
 * Context: Powers PartnerEditorDrawer and PartnerMcpEditor while enabling fast Node unit tests.
 * Exports/Usage: Import PartnerEditorDraft, McpServerDraftRow, COMMON_NATIVE_TOOLS, and conversion helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  AvatarHue,
  BundledPartnerTemplateSummary,
  EffortLevel,
  HarnessId,
  ModelTier,
  PartnerDetailRecord,
  PartnerMcpServerDefinition,
  PartnerSkillGrant,
  PassiveModelsConfig,
  PermissionMode,
  UpsertPartnerInput,
} from '../../types/index.ts';

type CommonNativeToolId = 'read_file' | 'write_file' | 'edit_file' | 'grep_search' | 'find_by_name' | 'list_dir' | 'run_command' | 'search_web';

function createNativeToolItem(id: CommonNativeToolId): { readonly id: string; readonly hint: string } {
  return { id, get hint() { return i18n.t(`partners:editor.nativeTools.${id}`); } };
}

export const COMMON_NATIVE_TOOLS: readonly { readonly id: string; readonly hint: string }[] = [
  createNativeToolItem('read_file'),
  createNativeToolItem('write_file'),
  createNativeToolItem('edit_file'),
  createNativeToolItem('grep_search'),
  createNativeToolItem('find_by_name'),
  createNativeToolItem('list_dir'),
  createNativeToolItem('run_command'),
  createNativeToolItem('search_web'),
];

export const READONLY_TOOL_PRESET = ['read_file', 'grep_search', 'find_by_name', 'list_dir'] as const;

export interface McpServerDraftRow {
  readonly rowId: string;
  readonly name: string;
  readonly type: 'http' | 'stdio';
  readonly url: string;
  readonly warmup: boolean;
  readonly command: string;
  readonly argsText: string;
  readonly cwd: string;
}

export interface PartnerEditorDraft {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly mainAgent: boolean;
  readonly subagent: boolean;
  readonly defaultHarness: HarnessId;
  readonly explicitHarness?: boolean;
  readonly modelTier: ModelTier;
  readonly defaultModel: string;
  readonly defaultEffort: EffortLevel;
  readonly ultracode: boolean;
  readonly fastMode?: boolean;
  readonly fallbackModels: string[];
  readonly defaultPermissionMode: PermissionMode;
  readonly agyModel: string;
  readonly claudeModel: string;
  readonly nativeTools: string[];
  readonly soulMarkdown: string;
  readonly mcpRows: McpServerDraftRow[];
  readonly skillsText: string;
  readonly tagsText: string;
  readonly skillGrants: Record<string, PartnerSkillGrant>;
  readonly delegatesTo: string[];
  readonly mbotControlEnabled: boolean;
  readonly passiveModels?: PassiveModelsConfig | null;
  readonly guideOnly?: boolean;
  readonly avatar?: string | null;
  readonly avatarColor?: AvatarHue | null;
}

const DEFAULT_SOUL_TEMPLATE = [
  '# Role & Mission',
  '',
  'You are a specialized MBot engineering partner.',
  '',
  '## Operating Principles',
  '- Read contracts and schemas before proposing changes.',
  '- Keep edits minimal, verifiable, and strictly scoped.',
].join('\n');

export function slugifyPartnerId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function createMcpDraftRow(type: 'http' | 'stdio', index = 1): McpServerDraftRow {
  return {
    rowId: `mcp-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`,
    name: '',
    type,
    url: '',
    warmup: false,
    command: '',
    argsText: '',
    cwd: '',
  };
}

export function isDefaultPartnerId(partnerId: string | null | undefined): boolean {
  const pid = (partnerId ?? '').trim();
  return pid === 'default' || pid === 'default-agy' || pid === 'default-claude';
}

function hasBlockedPartnerFlags(partner: {
  readonly builtIn?: boolean;
  readonly readOnly?: boolean;
  readonly useDefaultAgent?: boolean;
  readonly guideOnly?: boolean;
  readonly manifest?: { readonly guideOnly?: boolean };
}): boolean {
  if (partner.builtIn || partner.readOnly || partner.useDefaultAgent) return true;
  return Boolean(partner.guideOnly || partner.manifest?.guideOnly);
}

export function isCustomDeletablePartner(
  partner:
    | {
        readonly partnerId?: string;
        readonly id?: string;
        readonly builtIn?: boolean;
        readonly readOnly?: boolean;
        readonly useDefaultAgent?: boolean;
        readonly guideOnly?: boolean;
        readonly manifest?: { readonly guideOnly?: boolean };
      }
    | null
    | undefined,
): boolean {
  if (!partner) return false;
  const pid = (partner.partnerId ?? partner.id ?? '').trim();
  if (!pid || isDefaultPartnerId(pid)) return false;
  return !hasBlockedPartnerFlags(partner);
}

export function createBlankPartnerDraft(
  defaultHarness: HarnessId = 'agy',
  defaultPermissionMode: PermissionMode = 'default',
): PartnerEditorDraft {
  return {
    id: '',
    name: '',
    description: '',
    mainAgent: true,
    subagent: true,
    defaultHarness,
    modelTier: 'inherit',
    defaultModel: '',
    defaultEffort: 'high',
    ultracode: false,
    fastMode: false,
    fallbackModels: [],
    defaultPermissionMode,
    agyModel: '',
    claudeModel: '',
    nativeTools: [...READONLY_TOOL_PRESET],
    soulMarkdown: DEFAULT_SOUL_TEMPLATE,
    mcpRows: [],
    skillsText: '',
    tagsText: '',
    skillGrants: {},
    delegatesTo: [],
    mbotControlEnabled: false,
  };
}

function mcpServersToRows(
  servers: Readonly<Record<string, PartnerMcpServerDefinition>>,
): McpServerDraftRow[] {
  return Object.entries(servers).map(([name, def], idx) => {
    const base = createMcpDraftRow(def.type, idx);
    if (def.type === 'http') {
      return { ...base, name, type: 'http', url: def.url, warmup: Boolean(def.warmup) };
    }
    return {
      ...base,
      name,
      type: 'stdio',
      command: def.command,
      argsText: (def.args ?? []).join(' '),
      cwd: def.cwd ?? '',
    };
  });
}

function resolveSkillGrants(
  manifest: PartnerDetailRecord['manifest'],
): Record<string, PartnerSkillGrant> {
  const grants: Record<string, PartnerSkillGrant> = {};
  for (const [k, v] of Object.entries(manifest.skillGrants ?? {})) {
    grants[k] = { enabled: Boolean(v.enabled), ...(v.pinned ? { pinned: true } : {}) };
  }
  for (const skillId of manifest.skills) {
    if (!grants[skillId]) grants[skillId] = { enabled: true };
  }
  return grants;
}

function resolveHarnessModelPair(
  manifest: PartnerDetailRecord['manifest'],
  defaultHarness: HarnessId,
): { readonly agyModel: string; readonly claudeModel: string; readonly fallbackModel: string } {
  const models = manifest.harnessModels;
  const agyModel = models?.agy ?? '';
  const claudeModel = models?.['claude-code'] ?? '';
  const fallbackModel = defaultHarness === 'claude-code' ? claudeModel : agyModel;
  return { agyModel, claudeModel, fallbackModel };
}

function resolveDraftModelFields(detail: PartnerDetailRecord) {
  const m = detail.manifest;
  const { agyModel, claudeModel, fallbackModel } = resolveHarnessModelPair(m, detail.defaultHarness);
  return {
    defaultHarness: m.defaultHarness ?? detail.defaultHarness,
    modelTier: m.modelTier,
    defaultModel: m.defaultModel ?? fallbackModel,
    defaultEffort: m.defaultEffort ?? 'high',
    ultracode: Boolean(m.ultracode),
    ...(m.fastMode !== undefined ? { fastMode: Boolean(m.fastMode) } : {}),
    fallbackModels: m.fallbackModels ? [...m.fallbackModels] : [],
    defaultPermissionMode: m.defaultPermissionMode ?? 'default',
    agyModel,
    claudeModel,
  };
}

function resolveDraftFlags(detail: PartnerDetailRecord) {
  const m = detail.manifest;
  return {
    mainAgent: m.mainAgent ?? true,
    subagent: m.subagent ?? true,
    mbotControlEnabled: Boolean(m.mbotControlEnabled ?? isDefaultPartnerId(detail.id)),
    ...(m.passiveModels ? { passiveModels: { ...m.passiveModels } } : {}),
    ...(m.guideOnly !== undefined ? { guideOnly: Boolean(m.guideOnly) } : {}),
    avatar: m.avatar ?? detail.avatar ?? null,
    avatarColor: m.avatarColor ?? detail.avatarColor ?? null,
  };
}

export function detailToPartnerDraft(detail: PartnerDetailRecord): PartnerEditorDraft {
  const m = detail.manifest;
  return {
    id: detail.id,
    name: m.name,
    description: m.description,
    ...resolveDraftFlags(detail),
    ...resolveDraftModelFields(detail),
    nativeTools: [...m.nativeTools],
    soulMarkdown: detail.soulMarkdown,
    mcpRows: mcpServersToRows(detail.mcpConfig.servers),
    skillsText: m.skills.join(', '),
    tagsText: (m.tags ?? []).join(', '),
    skillGrants: resolveSkillGrants(m),
    delegatesTo: m.delegatesTo ? [...m.delegatesTo] : [],
  };
}

export function clonePartnerDraft(detail: PartnerDetailRecord): PartnerEditorDraft {
  const base = detailToPartnerDraft(detail);
  return {
    ...base,
    id: slugifyPartnerId(`${detail.id}-custom`),
    name: `${detail.manifest.name} (${i18n.t('partners:editor.customCopySuffix')})`,
    guideOnly: false,
    mainAgent: true,
    subagent: true,
  };
}

function splitCsvTokens(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

function splitSpaceArgs(raw: string): string[] {
  return raw
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function validateMcpRows(rows: readonly McpServerDraftRow[]): string | null {
  const seenNames = new Set<string>();
  for (const row of rows) {
    const serverName = row.name.trim();
    if (!serverName) return i18n.t('partners:editor.validation.mcpNameRequired');
    if (seenNames.has(serverName)) return i18n.t('partners:editor.validation.mcpNameDuplicate', { name: serverName });
    seenNames.add(serverName);
    if (row.type === 'http' && !row.url.trim()) return i18n.t('partners:editor.validation.mcpUrlRequired', { name: serverName });
    if (row.type === 'stdio' && !row.command.trim()) return i18n.t('partners:editor.validation.mcpCommandRequired', { name: serverName });
  }
  return null;
}

export function validatePartnerDraft(
  draft: PartnerEditorDraft,
  mode: 'create' | 'edit',
): string | null {
  if (!draft.name.trim()) return i18n.t('partners:editor.validation.nameRequired');
  if (mode === 'create') {
    const resolvedId = draft.id.trim() || slugifyPartnerId(draft.name);
    if (!resolvedId) return i18n.t('partners:editor.validation.idRequired');
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(resolvedId)) return i18n.t('partners:editor.validation.idInvalid');
  }
  return validateMcpRows(draft.mcpRows);
}

function rowsToMcpRecord(rows: readonly McpServerDraftRow[]): Record<string, PartnerMcpServerDefinition> {
  const servers: Record<string, PartnerMcpServerDefinition> = {};
  for (const row of rows) {
    const key = row.name.trim();
    if (!key) continue;
    if (row.type === 'http') {
      servers[key] = {
        type: 'http',
        url: row.url.trim(),
        ...(row.warmup ? { warmup: true } : {}),
      };
    } else {
      const args = splitSpaceArgs(row.argsText);
      const cwd = row.cwd.trim();
      servers[key] = {
        type: 'stdio',
        command: row.command.trim(),
        ...(args.length > 0 ? { args } : {}),
        ...(cwd ? { cwd } : {}),
      };
    }
  }
  return servers;
}

export function inferPartnerHarness(
  defaultModel: string,
  fallbackHarness: HarnessId = 'agy',
): HarnessId {
  const clean = defaultModel.trim().toLowerCase();
  if (!clean) return fallbackHarness;
  if (/(?:claude|fable|sonnet|opus|haiku)/.test(clean)) return 'claude-code';
  if (/(?:gemini|gpt|o1|o3|o4|antigravity)/.test(clean)) return 'agy';
  return fallbackHarness;
}

function resolveHarnessModels(
  draft: PartnerEditorDraft,
  inferredHarness: HarnessId,
  cleanDefaultModel: string,
): UpsertPartnerInput['harnessModels'] {
  const agy = draft.agyModel.trim() || (inferredHarness === 'agy' ? cleanDefaultModel : '');
  const cc = draft.claudeModel.trim() || (inferredHarness === 'claude-code' ? cleanDefaultModel : '');
  if (!agy && !cc) return undefined;
  return { ...(agy ? { agy } : {}), ...(cc ? { 'claude-code': cc } : {}) };
}

function resolveTargetPartnerId(draft: PartnerEditorDraft, mode: 'create' | 'edit'): string {
  return mode === 'create' ? (draft.id.trim() || slugifyPartnerId(draft.name)) : draft.id.trim();
}

function buildUpsertMetadata(
  draft: PartnerEditorDraft,
  mode: 'create' | 'edit',
  cleanDefaultModel: string,
): Pick<UpsertPartnerInput, 'id' | 'defaultModel' | 'passiveModels' | 'guideOnly' | 'avatar' | 'avatarColor'> {
  const resolvedId = resolveTargetPartnerId(draft, mode);
  const defaultModelPatch = cleanDefaultModel
    ? { defaultModel: cleanDefaultModel }
    : mode === 'edit'
      ? { defaultModel: null }
      : {};
  return {
    ...(resolvedId ? { id: resolvedId } : {}),
    ...defaultModelPatch,
    ...(draft.passiveModels !== undefined ? { passiveModels: draft.passiveModels } : {}),
    ...(draft.guideOnly !== undefined ? { guideOnly: draft.guideOnly } : {}),
    ...(draft.avatar !== undefined ? { avatar: draft.avatar } : {}),
    ...(draft.avatarColor !== undefined ? { avatarColor: draft.avatarColor } : {}),
  };
}

export function draftToUpsertPartnerInput(
  draft: PartnerEditorDraft,
  mode: 'create' | 'edit',
): UpsertPartnerInput {
  const cleanDefaultModel = draft.defaultModel.trim();
  const inferredHarness = draft.explicitHarness
    ? draft.defaultHarness
    : inferPartnerHarness(cleanDefaultModel, draft.defaultHarness);
  const harnessModels = resolveHarnessModels(draft, inferredHarness, cleanDefaultModel);
  const grantedSkills = Object.entries(draft.skillGrants)
    .filter(([, g]) => g.enabled)
    .map(([id]) => id);
  const skills = Array.from(new Set([...splitCsvTokens(draft.skillsText), ...grantedSkills]));

  return {
    ...buildUpsertMetadata(draft, mode, cleanDefaultModel),
    name: draft.name.trim(),
    description: draft.description.trim(),
    mainAgent: draft.mainAgent,
    subagent: draft.subagent,
    defaultHarness: inferredHarness,
    modelTier: draft.modelTier,
    defaultEffort: draft.defaultEffort,
    ultracode: inferredHarness === 'claude-code' ? draft.ultracode : false,
    ...(draft.fastMode !== undefined ? { fastMode: inferredHarness === 'claude-code' ? draft.fastMode : false } : {}),
    fallbackModels: Array.from(new Set(draft.fallbackModels.map((f) => f.trim()).filter(Boolean))),
    defaultPermissionMode: draft.defaultPermissionMode,
    ...(harnessModels ? { harnessModels } : {}),
    nativeTools: Array.from(new Set(draft.nativeTools.map((t) => t.trim()).filter(Boolean))),
    soulMarkdown: draft.soulMarkdown,
    mcpConfig: { servers: rowsToMcpRecord(draft.mcpRows) },
    skills,
    tags: splitCsvTokens(draft.tagsText),
    skillGrants: draft.skillGrants,
    delegatesTo: Array.from(new Set(draft.delegatesTo.map((d) => d.trim()).filter(Boolean))),
    mbotControlEnabled: draft.mbotControlEnabled,
  };
}

export function countSoulMetrics(markdown: string): { lines: number; chars: number } {
  const chars = markdown.length;
  const lines = chars === 0 ? 1 : markdown.split(/\r?\n/).length;
  return { lines, chars };
}

export function getInitialSelectedBundledIds(
  items: readonly BundledPartnerTemplateSummary[],
): string[] {
  return items.filter((item) => !item.installed).map((item) => item.id);
}

export function resolveBundledSelectionOnOverwriteToggle(
  items: readonly BundledPartnerTemplateSummary[],
  currentSelectedIds: readonly string[],
  nextOverwriteExisting: boolean,
): string[] {
  if (nextOverwriteExisting && currentSelectedIds.length === 0) {
    return items.map((item) => item.id);
  }
  return [...currentSelectedIds];
}

export function resolveEligibleRestorePartnerIds(
  items: readonly BundledPartnerTemplateSummary[],
  selectedIds: readonly string[],
  overwriteExisting: boolean,
): string[] {
  const selectedSet = new Set(selectedIds);
  return items
    .filter((item) => selectedSet.has(item.id) && (overwriteExisting || !item.installed))
    .map((item) => item.id);
}

export function canSubmitBundledRestore(
  items: readonly BundledPartnerTemplateSummary[],
  selectedIds: readonly string[],
  overwriteExisting: boolean,
): boolean {
  return resolveEligibleRestorePartnerIds(items, selectedIds, overwriteExisting).length > 0;
}

export function getBundledRestoreHint(
  items: readonly BundledPartnerTemplateSummary[],
  selectedIds: readonly string[],
  overwriteExisting: boolean,
): string | null {
  if (items.length === 0) return null;
  if (selectedIds.length === 0) return i18n.t('partners:bundled.selectAtLeastOne');
  const eligible = resolveEligibleRestorePartnerIds(items, selectedIds, overwriteExisting);
  if (eligible.length === 0) {
    return i18n.t('partners:bundled.alreadyInstalledHint');
  }
  return null;
}
