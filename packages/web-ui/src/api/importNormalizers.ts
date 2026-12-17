/**
 * Purpose: Schema-resilient normalizers for session import scans, batch executions, and partner soul payloads.
 * Context: Shields Wave 2 UI views from Phase 4A backend shape variations (array vs envelope, single vs batch).
 * Exports/Usage: Import normalizeImportScanResult, crossMarkImportedCandidates, normalizeExecuteImportResult, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../types/index.ts.
 */
import { i18n } from '../i18n/index.ts';
import type {
  ConversationRecord,
  ExecuteImportItemResult,
  ExecuteImportResult,
  ImportCandidateSummary,
  ImportScanResult,
  ImportSessionCandidate,
  ImportSource,
  ImportSourceCategory,
  PartnerSoulResponse,
} from '../types/index.ts';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveImportVariantLabel(
  rawSource: unknown,
  appDataDir?: string,
  explicitVariant?: string,
): string | undefined {
  const explicit = (explicitVariant ?? '').trim();
  if (explicit && !/^(?:agy[\s-]*)?cli$/i.test(explicit)) return explicit;
  const src = asTrimmedString(rawSource).toLowerCase();
  const dir = (appDataDir ?? '').trim().toLowerCase();
  if (src === 'claude' || src === 'claude-code' || src === 'cc') return undefined;
  if (src === 'antigravity-cli' || src === 'agy-cli' || /(?:^|[\\/.-])cli(?:$|[\\/.-])/.test(dir)) {
    return undefined;
  }
  if (dir.includes('preview') || dir.includes('insiders') || dir.includes('canary')) {
    return i18n.t('workspace:api.importVariantPreview');
  }
  if (dir.includes('gemini-app') || dir.includes('gemini_app') || dir.endsWith('/gemini')) {
    return 'Gemini App';
  }
  if (src === 'antigravity-desktop' || dir.includes('antigravity')) {
    return 'IDE';
  }
  return undefined;
}

export function classifyImportSource(rawSource: unknown): {
  category: ImportSourceCategory;
  label: string;
  canonicalSource: string;
} {
  const raw = asTrimmedString(rawSource);
  const key = raw.toLowerCase();
  if (
    key === 'antigravity' ||
    key === 'antigravity-desktop' ||
    key === 'antigravity-cli' ||
    key === 'agy' ||
    key === 'agy-cli'
  ) {
    return { category: 'antigravity', label: 'Antigravity', canonicalSource: 'antigravity' };
  }
  if (key === 'claude' || key === 'claude-code' || key === 'cc') {
    return { category: 'claude', label: 'Claude', canonicalSource: 'claude' };
  }
  return { category: 'other', label: raw || 'External', canonicalSource: raw || 'other' };
}

export function formatDisplayPath(cwd: string): string {
  const cleaned = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '~';
  const macMatch = /^\/Users\/[^/]+(\/.*)?$/.exec(cleaned);
  if (macMatch) return `~${macMatch[1] ?? ''}`;
  const linuxMatch = /^\/home\/[^/]+(\/.*)?$/.exec(cleaned);
  if (linuxMatch) return `~${linuxMatch[1] ?? ''}`;
  return cleaned;
}

export function deriveProjectGroup(cwd: string): {
  groupKey: string;
  groupName: string;
  displayPath: string;
} {
  const cleaned = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) {
    return { groupKey: 'dialogue', groupName: 'Direct Sessions', displayPath: '~' };
  }
  const idx = cleaned.lastIndexOf('/');
  const groupName = idx >= 0 ? cleaned.slice(idx + 1) || '/' : cleaned;
  return { groupKey: cleaned, groupName, displayPath: formatDisplayPath(cleaned) };
}

function normalizeIsoTimestamp(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw.trim();
  }
  return new Date(0).toISOString();
}

export function normalizeImportCandidate(raw: unknown, index = 0): ImportSessionCandidate | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const externalId = asTrimmedString(rec.externalId ?? rec.id ?? rec.sessionId);
  if (!externalId) return null;

  const rawSourceField = rec.source ?? rec.sourceCategory;
  const sourceInfo = classifyImportSource(rawSourceField);
  const appDataDir = asTrimmedString(rec.appDataDir) || undefined;
  const variantLabel = resolveImportVariantLabel(rawSourceField, appDataDir, asTrimmedString(rec.variantLabel));
  const key = asTrimmedString(rec.key) || `${sourceInfo.canonicalSource}::${externalId}`;
  const cwd = asTrimmedString(rec.cwd);
  const derivedGroup = deriveProjectGroup(cwd);
  const detectedAgent = asTrimmedString(rec.detectedAgent ?? rec.agentSlug) || null;
  const defaultAgentFallback =
    !detectedAgent || detectedAgent === 'default-agy' || detectedAgent === 'default-claude';
  const useDefaultAgent =
    typeof rec.useDefaultAgent === 'boolean' ? rec.useDefaultAgent : defaultAgentFallback;
  const rawSteps = Number(rec.stepCount ?? rec.messageCount ?? 0);
  const importedConvId = asTrimmedString(rec.importedConversationId) || null;

  return {
    key,
    source: sourceInfo.canonicalSource,
    sourceCategory: sourceInfo.category,
    sourceLabel: asTrimmedString(rec.sourceLabel) || sourceInfo.label,
    ...(variantLabel ? { variantLabel } : {}),
    ...(appDataDir ? { appDataDir } : {}),
    externalId,
    title: asTrimmedString(rec.title) || `Session ${index + 1}`,
    cwd,
    displayPath: asTrimmedString(rec.displayPath ?? rec.groupPath) || derivedGroup.displayPath,
    groupKey: asTrimmedString(rec.groupKey) || derivedGroup.groupKey,
    groupName: asTrimmedString(rec.groupName) || derivedGroup.groupName,
    detectedAgent,
    useDefaultAgent,
    model: asTrimmedString(rec.model) || null,
    stepCount: Number.isFinite(rawSteps) && rawSteps >= 0 ? Math.floor(rawSteps) : 0,
    updatedAt: normalizeIsoTimestamp(rec.updatedAt),
    alreadyImported: Boolean(rec.alreadyImported || importedConvId),
    importedConversationId: importedConvId,
  };
}

function buildConversationImportLookup(conversations: readonly ConversationRecord[]): {
  byId: Set<string>;
  byExternalId: Map<string, string>;
} {
  const byId = new Set<string>();
  const byExternalId = new Map<string, string>();
  for (const conv of conversations) {
    byId.add(conv.id);
    const meta = asRecord(conv.meta);
    const importedFrom = asRecord(meta?.importedFrom);
    const extId =
      asTrimmedString(importedFrom?.externalId) || asTrimmedString(meta?.externalId);
    if (extId) byExternalId.set(extId.toLowerCase(), conv.id);
  }
  return { byId, byExternalId };
}

export function crossMarkImportedCandidates(
  scan: ImportScanResult,
  conversations: readonly ConversationRecord[],
): ImportScanResult {
  if (conversations.length === 0) return scan;
  const lookup = buildConversationImportLookup(conversations);
  const candidates = scan.candidates.map((item) => {
    const matchedByExt = lookup.byExternalId.get(item.externalId.toLowerCase()) ?? null;
    const verifiedExisting =
      item.importedConversationId && lookup.byId.has(item.importedConversationId)
        ? item.importedConversationId
        : null;
    const importedConversationId = matchedByExt ?? verifiedExisting ?? item.importedConversationId;
    const alreadyImported = Boolean(matchedByExt || verifiedExisting || item.alreadyImported);
    if (
      alreadyImported === item.alreadyImported &&
      importedConversationId === item.importedConversationId
    ) {
      return item;
    }
    return { ...item, alreadyImported, importedConversationId };
  });
  return { ...scan, candidates };
}

function aggregateSourceBuckets(
  candidates: readonly ImportSessionCandidate[],
  rawSources: unknown,
): Array<{ id: string; label: string; count: number }> {
  if (Array.isArray(rawSources) && rawSources.length > 0) {
    const parsed = rawSources
      .map((entry) => {
        const rec = asRecord(entry);
        const id = asTrimmedString(rec?.id);
        if (!id) return null;
        const info = classifyImportSource(id);
        const count = Number(rec?.count ?? 0);
        return {
          id,
          label: asTrimmedString(rec?.label) || info.label,
          count: Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0,
        };
      })
      .filter((x): x is { id: string; label: string; count: number } => x !== null);
    if (parsed.length > 0) return parsed;
  }

  const map = new Map<string, { id: string; label: string; count: number }>();
  for (const item of candidates) {
    const prev = map.get(item.source);
    if (prev) prev.count += 1;
    else map.set(item.source, { id: item.source, label: item.sourceLabel, count: 1 });
  }
  return Array.from(map.values());
}

export function normalizeImportScanResult(
  raw: unknown,
  existingConversations: readonly ConversationRecord[] = [],
): ImportScanResult {
  const rec = asRecord(raw);
  const rawCandidates = Array.isArray(raw)
    ? raw
    : Array.isArray(rec?.candidates)
      ? rec.candidates
      : [];

  const candidates = rawCandidates
    .map((item, idx) => normalizeImportCandidate(item, idx))
    .filter((item): item is ImportSessionCandidate => item !== null)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const sources = aggregateSourceBuckets(candidates, rec?.sources);
  const scannedAt = rec?.scannedAt !== undefined ? normalizeIsoTimestamp(rec.scannedAt) : new Date().toISOString();
  return crossMarkImportedCandidates({ candidates, sources, scannedAt }, existingConversations);
}

export function toImportCandidateSummary(item: ImportSessionCandidate): ImportCandidateSummary {
  const validSource: ImportSource = item.sourceCategory === 'claude' ? 'claude' : 'antigravity';
  return {
    source: validSource,
    externalId: item.externalId,
    title: item.title,
    cwd: item.cwd,
    detectedAgent: item.detectedAgent,
    model: item.model,
    ...(item.variantLabel ? { variantLabel: item.variantLabel } : {}),
    ...(item.appDataDir ? { appDataDir: item.appDataDir } : {}),
    stepCount: item.stepCount,
    updatedAt: item.updatedAt,
    alreadyImported: item.alreadyImported,
    ...(item.importedConversationId ? { importedConversationId: item.importedConversationId } : {}),
  };
}

function normalizeBatchItem(raw: unknown, index: number): ExecuteImportItemResult | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const nestedConv = asRecord(rec.conversation);
  const convId =
    asTrimmedString(rec.conversationId ?? rec.sessionId ?? nestedConv?.id) || null;
  const externalId = asTrimmedString(rec.externalId ?? rec.id) || `item-${index}`;
  const source = asTrimmedString(rec.source) || 'antigravity';
  const key = asTrimmedString(rec.key) || `${source}::${externalId}`;
  const status = asTrimmedString(rec.status) || (convId ? 'imported' : 'failed');
  const rawCount = rec.messageCount ?? rec.importedMessageCount ?? rec.messagesWritten;
  const error = asTrimmedString(rec.error);

  return {
    key,
    externalId,
    conversationId: convId,
    status,
    ...(typeof rawCount === 'number' && Number.isFinite(rawCount) ? { messageCount: rawCount } : {}),
    ...(error ? { error } : {}),
  };
}

export function normalizeExecuteImportResult(
  raw: unknown,
  fallback?: { key?: string; source?: string; externalId?: string },
): ExecuteImportResult {
  if (Array.isArray(raw)) {
    const items = raw
      .map((entry, idx) => normalizeBatchItem(entry, idx))
      .filter((x): x is ExecuteImportItemResult => x !== null);
    const ids = Array.from(new Set(items.map((i) => i.conversationId).filter((id): id is string => Boolean(id))));
    return { importedConversationIds: ids, items };
  }

  const rec = asRecord(raw);
  if (!rec) return { importedConversationIds: [], items: [] };

  const singleConv = asRecord(rec.conversation) as ConversationRecord | null;
  if (singleConv && typeof singleConv.id === 'string' && !Array.isArray(rec.items)) {
    const extId = fallback?.externalId || asTrimmedString(rec.externalId) || singleConv.id;
    const key = fallback?.key || `${fallback?.source ?? 'antigravity'}::${extId}`;
    const msgCount = typeof rec.importedMessageCount === 'number' ? rec.importedMessageCount : undefined;
    return {
      importedConversationIds: [singleConv.id],
      items: [{ key, externalId: extId, conversationId: singleConv.id, status: 'imported', messageCount: msgCount }],
    };
  }

  const rawItems = Array.isArray(rec.items) ? rec.items : Array.isArray(rec.results) ? rec.results : [];
  const items = rawItems
    .map((entry, idx) => normalizeBatchItem(entry, idx))
    .filter((x): x is ExecuteImportItemResult => x !== null);
  const rawIds = Array.isArray(rec.importedConversationIds)
    ? rec.importedConversationIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const itemIds = items.map((i) => i.conversationId).filter((id): id is string => Boolean(id));
  const importedConversationIds = Array.from(new Set([...rawIds, ...itemIds]));
  return { importedConversationIds, items };
}

export function normalizePartnerSoulResponse(partnerId: string, raw: unknown): PartnerSoulResponse {
  if (typeof raw === 'string') return { partnerId, content: raw };
  const rec = asRecord(raw);
  if (!rec) return { partnerId, content: '' };
  const content =
    (typeof rec.content === 'string' ? rec.content : undefined) ??
    (typeof rec.soulMarkdown === 'string' ? rec.soulMarkdown : undefined) ??
    (typeof rec.soul === 'string' ? rec.soul : undefined) ??
    (typeof rec.markdown === 'string' ? rec.markdown : undefined) ??
    '';
  return { partnerId: asTrimmedString(rec.partnerId) || partnerId, content };
}
