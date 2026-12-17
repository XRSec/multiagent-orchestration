/**
 * Purpose: Atomic Markdown MEMORY.md projection and cascade cleanup for three-tier partner and group memories.
 * Context: Mirrors Tier 1 (partner DM private), Tier 2 (partner group private), and Tier 3 (group shared G/S/W/U) to disk.
 * Exports/Usage: Export projectPartnerDmMemoryMarkdown, projectPartnerGroupPrivateMemoryMarkdown, projectGroupSharedMemoryMarkdown, cleanupConversationMemoryFiles, cleanupPartnerMemoryFiles.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, node:crypto, node:fs, node:path), ./partner-memory-store.ts, ./types.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PartnerMemoryCategory, PartnerMemoryRecord } from './partner-memory-store.ts';
import type { BlackboardDigestRecord } from './types.ts';

const SAFE_SEGMENT_ID_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;

const MEMORY_CATEGORY_SECTIONS: ReadonlyArray<{ readonly key: PartnerMemoryCategory; readonly title: string }> = [
  { key: 'preference', title: 'Preferences' },
  { key: 'decision', title: 'Decisions' },
  { key: 'workflow', title: 'Workflows' },
  { key: 'fact', title: 'Facts' },
];

const DIGEST_PREFIX_SECTIONS: ReadonlyArray<{ readonly prefix: string; readonly title: string }> = [
  { prefix: 'G', title: 'Global Rules & Conventions (G-*)' },
  { prefix: 'S', title: 'Group Shared State & Decisions (S-*)' },
  { prefix: 'W', title: 'Workspace Context (W-*)' },
  { prefix: 'U', title: 'User Preferences & Context (U-*)' },
];

function assertSafeSegmentId(rawId: string, label: string): string {
  const trimmed = rawId.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('..')
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('\0')
    || !SAFE_SEGMENT_ID_RE.test(trimmed)
  ) {
    throw new Error(`Invalid ${label} for memory projection: ${rawId}`);
  }
  return trimmed;
}

function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function formatPartnerMemoryLine(memory: PartnerMemoryRecord): string {
  const cleanContent = memory.content.replace(/\s+/g, ' ').trim();
  const wsHint = (memory.scopeKind ?? 'dm') === 'dm' && memory.workspaceRoot !== '*'
    ? ` _(workspace: \`${memory.workspaceRoot}\`)_`
    : '';
  return `- **${memory.keySlug}**: ${cleanContent}${wsHint}`;
}

function renderPartnerMemorySections(memories: readonly PartnerMemoryRecord[]): string[] {
  const lines: string[] = [];
  for (const section of MEMORY_CATEGORY_SECTIONS) {
    const items = memories.filter((m) => m.category === section.key);
    lines.push(`## ${section.title}`);
    if (items.length === 0) {
      lines.push('- _(none)_', '');
      continue;
    }
    for (const item of items) lines.push(formatPartnerMemoryLine(item));
    lines.push('');
  }
  return lines;
}

export interface ProjectPartnerDmMemoryInput {
  readonly stateDir: string;
  readonly partnerId: string;
  readonly memories: readonly PartnerMemoryRecord[];
  readonly partnerName?: string;
  readonly nowIso?: string;
}

export function projectPartnerDmMemoryMarkdown(input: ProjectPartnerDmMemoryInput): string {
  const partnerId = assertSafeSegmentId(input.partnerId, 'partnerId');
  const rootDir = path.resolve(input.stateDir);
  const outPath = path.join(rootDir, 'partners', partnerId, 'MEMORY.md');
  const active = input.memories.filter((m) => m.status === 'active' && (m.scopeKind ?? 'dm') === 'dm');
  const label = input.partnerName?.trim() ? `${input.partnerName.trim()} (${partnerId})` : partnerId;
  const header = [
    `# Partner DM Private Memory — ${label}`,
    '',
    `- Scope: \`dm\` (Tier 1 Private)`,
    `- Updated: ${input.nowIso ?? new Date().toISOString()}`,
    `- Active entries: ${active.length}`,
    '',
  ];
  writeTextAtomic(outPath, [...header, ...renderPartnerMemorySections(active)].join('\n'));
  return outPath;
}

export interface ProjectPartnerGroupPrivateMemoryInput {
  readonly stateDir: string;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly memories: readonly PartnerMemoryRecord[];
  readonly partnerName?: string;
  readonly groupTitle?: string;
  readonly nowIso?: string;
}

export function projectPartnerGroupPrivateMemoryMarkdown(input: ProjectPartnerGroupPrivateMemoryInput): string {
  const conversationId = assertSafeSegmentId(input.conversationId, 'conversationId');
  const partnerId = assertSafeSegmentId(input.partnerId, 'partnerId');
  const rootDir = path.resolve(input.stateDir);
  const outPath = path.join(rootDir, 'groups', conversationId, 'partners', partnerId, 'MEMORY.md');
  const active = input.memories.filter(
    (m) => m.status === 'active' && m.scopeKind === 'group_private' && (!m.scopeId || m.scopeId === conversationId),
  );
  const partnerLabel = input.partnerName?.trim() ? `${input.partnerName.trim()} (${partnerId})` : partnerId;
  const groupLabel = input.groupTitle?.trim() ? `${input.groupTitle.trim()} (${conversationId})` : conversationId;
  const header = [
    `# Partner Group-Private Memory — ${partnerLabel}`,
    '',
    `- Scope: \`group_private\` (Tier 2 Private to \`${partnerId}\` in \`${groupLabel}\`)`,
    `- Updated: ${input.nowIso ?? new Date().toISOString()}`,
    `- Active entries: ${active.length}`,
    '',
  ];
  writeTextAtomic(outPath, [...header, ...renderPartnerMemorySections(active)].join('\n'));
  return outPath;
}

export interface ProjectGroupSharedMemoryInput {
  readonly stateDir: string;
  readonly conversationId: string;
  readonly digests: readonly BlackboardDigestRecord[];
  readonly groupTitle?: string;
  readonly nowIso?: string;
}

function renderDigestSectionLines(digests: readonly BlackboardDigestRecord[]): string[] {
  const lines: string[] = [];
  const matchedIds = new Set<string>();
  for (const section of DIGEST_PREFIX_SECTIONS) {
    const items = digests
      .filter((d) => d.keyId.startsWith(`${section.prefix}-`))
      .sort((a, b) => a.keyId.localeCompare(b.keyId));
    lines.push(`## ${section.title}`);
    if (items.length === 0) {
      lines.push('- _(none)_', '');
      continue;
    }
    for (const item of items) {
      matchedIds.add(item.id);
      lines.push(`- **${item.keyId}**: ${item.content.replace(/\s+/g, ' ').trim()}`);
    }
    lines.push('');
  }
  const extra = digests.filter((d) => !matchedIds.has(d.id));
  if (extra.length > 0) {
    lines.push('## Other Digests');
    for (const item of extra) lines.push(`- **${item.keyId}**: ${item.content.replace(/\s+/g, ' ').trim()}`);
    lines.push('');
  }
  return lines;
}

export function projectGroupSharedMemoryMarkdown(input: ProjectGroupSharedMemoryInput): string {
  const conversationId = assertSafeSegmentId(input.conversationId, 'conversationId');
  const rootDir = path.resolve(input.stateDir);
  const outPath = path.join(rootDir, 'groups', conversationId, 'MEMORY.md');
  const active = input.digests.filter((d) => d.status === 'active');
  const groupLabel = input.groupTitle?.trim() ? `${input.groupTitle.trim()} (${conversationId})` : conversationId;
  const header = [
    `# Group Shared Memory — ${groupLabel}`,
    '',
    `- Scope: \`group_shared\` (Tier 3 Shared Blackboard Digests)`,
    `- Updated: ${input.nowIso ?? new Date().toISOString()}`,
    `- Active digests: ${active.length}`,
    '',
  ];
  writeTextAtomic(outPath, [...header, ...renderDigestSectionLines(active)].join('\n'));
  return outPath;
}

const EXCLUDED_MEMORY_ORIGINS = new Set(['routine', 'system', 'companion']);

function isExcludedGroupMemoryMeta(metaJson: string | null): boolean {
  if (!metaJson) return false;
  try {
    const meta = JSON.parse(metaJson) as Record<string, unknown>;
    if (!meta || typeof meta !== 'object') return false;
    if (meta.ephemeral === true || meta.hidden === true || meta.hiddenInSidebar === true || meta.sourceSession === true) return true;
    if (Boolean(meta.routineId)) return true;
    return typeof meta.origin === 'string' && EXCLUDED_MEMORY_ORIGINS.has(meta.origin);
  } catch {
    return false;
  }
}

export function shouldProjectGroupSharedMemory(
  db: DatabaseSync,
  conversationId: string,
): { readonly eligible: boolean; readonly groupTitle?: string } {
  const tbl = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'conversations'").get() as { ok?: number } | undefined;
  if (!tbl?.ok) return { eligible: true };
  const row = db.prepare('SELECT kind, title, meta_json, trashed_at FROM conversations WHERE id = ?').get(conversationId) as
    | { kind?: string; title?: string | null; meta_json?: string | null; trashed_at?: string | null }
    | undefined;
  if (!row) return { eligible: true };
  if (row.kind !== 'group' || row.trashed_at !== null) return { eligible: false };
  if (isExcludedGroupMemoryMeta(row.meta_json ?? null)) return { eligible: false };
  const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined;
  return title ? { eligible: true, groupTitle: title } : { eligible: true };
}

export function projectGroupSharedMemoryIfEligible(
  db: DatabaseSync,
  input: ProjectGroupSharedMemoryInput,
): string | undefined {
  const check = shouldProjectGroupSharedMemory(db, input.conversationId);
  if (!check.eligible) return undefined;
  return projectGroupSharedMemoryMarkdown({
    ...input,
    ...(input.groupTitle ? {} : check.groupTitle ? { groupTitle: check.groupTitle } : {}),
  });
}

export function cleanupConversationMemoryFiles(stateDir: string, conversationId: string): boolean {
  const safeConvId = assertSafeSegmentId(conversationId, 'conversationId');
  const groupDir = path.join(path.resolve(stateDir), 'groups', safeConvId);
  const memoryMd = path.join(groupDir, 'MEMORY.md');
  const partnersDir = path.join(groupDir, 'partners');
  let removed = false;
  if (fs.existsSync(memoryMd)) {
    fs.rmSync(memoryMd, { force: true });
    removed = true;
  }
  if (fs.existsSync(partnersDir)) {
    fs.rmSync(partnersDir, { recursive: true, force: true });
    removed = true;
  }
  return removed;
}

export function cleanupPartnerMemoryFiles(stateDir: string, partnerId: string): boolean {
  const safePartnerId = assertSafeSegmentId(partnerId, 'partnerId');
  const rootDir = path.resolve(stateDir);
  let removed = false;
  const dmPartnerDir = path.join(rootDir, 'partners', safePartnerId);
  if (fs.existsSync(dmPartnerDir)) {
    fs.rmSync(dmPartnerDir, { recursive: true, force: true });
    removed = true;
  }
  const groupsDir = path.join(rootDir, 'groups');
  if (!fs.existsSync(groupsDir)) return removed;
  for (const entry of fs.readdirSync(groupsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const groupPartnerDir = path.join(groupsDir, entry.name, 'partners', safePartnerId);
    if (fs.existsSync(groupPartnerDir)) {
      fs.rmSync(groupPartnerDir, { recursive: true, force: true });
      removed = true;
    }
  }
  return removed;
}
