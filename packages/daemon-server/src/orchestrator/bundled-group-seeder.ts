/**
 * Purpose: Bundled group template discovery, first-run seeding, non-resurrection ledger, and one-click restore service.
 * Context: Seeds default multi-partner group rooms into DaemonSqliteStore while respecting operator edits and deletions.
 * Exports/Usage: Export BundledGroupSeeder, BundledGroupSeederOptions, and resolveBundledGroupCwd from './bundled-group-seeder.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ./partner-registry.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import {
  BundledGroupTemplateSchema, GroupSettingsError, MAX_GROUP_EXTRA_DIRS, RestoreBundledGroupsInputSchema,
  type BundledGroupTemplate, type BundledGroupTemplateSummary, type ConversationMemberRecord,
  type ConversationRecord, type DaemonBundledGroupsFacade, type ListBundledGroupsResult,
  type ListBundledPartnersResult, type MemberRole, type RegisteredPartnerRecord,
  type RestoreBundledGroupsInput, type RestoreBundledGroupsResult,
  type RestoreBundledPartnersInput, type RestoreBundledPartnersResult,
} from '../contracts.ts';
import type { GroupWorkflowStore } from '../blackboard/group-workflow-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { ensureWorkflowSeeded, seedCoreDevWorkflowIfMissing } from './bundled-group-workflow-helper.ts';
import { ensureGroupDedicatedWorkspaceDir, expandTildeDir, isHomeDirPath } from './group-workspace-dir.ts';
import { canonicalizePartnerId } from './partner-registry.ts';

const DEFAULT_BUNDLED_GROUPS_DIR = fileURLToPath(new URL('../../bundled-groups', import.meta.url));
const SEEDED_LEDGER_FILE = 'seeded-bundled-groups.json';
const BUNDLED_GROUP_PRIORITY_ORDER = [
  'screen-remote', 'tunnelflow-dev', 'cem-dev', 'ops-hub', 'intel-center',
] as const;

interface SeededGroupEntry { seededAt: string; }
interface SeededBundledGroupsLedger { version: 1; seeded: Record<string, SeededGroupEntry>; }
interface ResolvedMember { partnerId: string; harness: HarnessId; role: MemberRole; }

export interface BundledGroupSeederOptions {
  readonly store: DaemonSqliteStore;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly bundledGroupsDir?: string;
  readonly reloadPartners: () => Promise<RegisteredPartnerRecord[]>;
  readonly listBundledPartners: () => Promise<ListBundledPartnersResult>;
  readonly restoreBundledPartners: (input?: RestoreBundledPartnersInput) => Promise<RestoreBundledPartnersResult>;
  readonly emitConversationUpserted: (conversation: ConversationRecord) => void;
  readonly closeConversationSessions?: (conversationId: string) => Promise<void>;
  readonly workflowStore?: GroupWorkflowStore;
}

export function buildBundledConversationId(templateId: string): string {
  return `conv_bundled_${templateId}`;
}

export function resolveBundledGroupCwd(cwdTemplate: string, workspaceRoot: string): string {
  const trimmed = cwdTemplate.trim();
  let candidate: string;
  if (trimmed === '~') candidate = os.homedir();
  else if (trimmed.startsWith('~/')) candidate = path.join(os.homedir(), trimmed.slice(2));
  else candidate = path.resolve(workspaceRoot, trimmed);
  try {
    if (fs.statSync(candidate).isDirectory()) return candidate;
  } catch { /* Fall back to workspaceRoot when target directory does not exist. */ }
  return path.resolve(workspaceRoot);
}

function resolveExistingDirCandidate(raw: string, workspaceRoot: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || isHomeDirPath(trimmed)) return null;
  const expanded = expandTildeDir(trimmed);
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(workspaceRoot, expanded);
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function resolveBundledGroupExtraDirs(
  tpl: BundledGroupTemplate,
  workspaceRoot: string,
  dedicatedCwd: string,
): string[] {
  const rawCandidates = [
    ...(tpl.extraDirTemplates ?? []),
    ...(tpl.cwdTemplate && !isHomeDirPath(tpl.cwdTemplate) ? [tpl.cwdTemplate] : []),
  ];
  const seen = new Set<string>([dedicatedCwd]);
  const out: string[] = [];
  for (const raw of rawCandidates) {
    const resolved = resolveExistingDirCandidate(raw, workspaceRoot);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
    if (out.length >= MAX_GROUP_EXTRA_DIRS) break;
  }
  return out;
}

function sortGroupTemplates(entries: BundledGroupTemplate[]): BundledGroupTemplate[] {
  const rank = new Map<string, number>(BUNDLED_GROUP_PRIORITY_ORDER.map((id, i) => [id, i]));
  return entries.sort((a, b) => {
    const rA = rank.get(a.id);
    const rB = rank.get(b.id);
    if (rA !== undefined && rB !== undefined) return rA - rB;
    if (rA !== undefined) return -1;
    if (rB !== undefined) return 1;
    return a.id.localeCompare(b.id);
  });
}

function findMatchingGroupConversation(
  conversations: readonly ConversationRecord[],
  templateId: string,
): ConversationRecord | undefined {
  const deterministicId = buildBundledConversationId(templateId);
  const matches = conversations.filter(
    (c) => c.id === deterministicId || (c.kind === 'group' && c.meta?.bundledGroupId === templateId),
  );
  return matches.find((c) => !c.trashedAt) ?? matches[0];
}

function resolveTargetGroupIds(
  requestedIds: readonly string[] | undefined,
  bundledIds: readonly string[],
  templateMap: ReadonlyMap<string, BundledGroupTemplate>,
): string[] {
  if (!requestedIds) return [...bundledIds];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const id of requestedIds) {
    if (!templateMap.has(id)) {
      throw new GroupSettingsError(400, 'VALIDATION_ERROR', `Unknown bundled group id: "${id}".`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  }
  return resolved;
}

function resolveTemplateMembers(store: DaemonSqliteStore, tpl: BundledGroupTemplate): ResolvedMember[] {
  const seen = new Set<string>();
  const members: ResolvedMember[] = [];
  for (const spec of tpl.members) {
    const canonicalId = canonicalizePartnerId(spec.partnerId);
    if (seen.has(canonicalId)) continue;
    const partner = store.getPartner(canonicalId);
    if (!partner || partner.guideOnly === true) continue;
    seen.add(canonicalId);
    members.push({ partnerId: partner.partnerId, harness: partner.defaultHarness, role: spec.role });
  }
  return members;
}

export class BundledGroupSeeder implements DaemonBundledGroupsFacade {
  readonly #store: DaemonSqliteStore;
  readonly #stateDir: string;
  readonly #workspaceRoot: string;
  #bundledGroupsDir: string;
  readonly #reloadPartners: () => Promise<RegisteredPartnerRecord[]>;
  readonly #listBundledPartners: () => Promise<ListBundledPartnersResult>;
  readonly #restoreBundledPartners: (input?: RestoreBundledPartnersInput) => Promise<RestoreBundledPartnersResult>;
  readonly #emitConversationUpserted: (conversation: ConversationRecord) => void;
  readonly #closeConversationSessions?: (conversationId: string) => Promise<void>;
  readonly #workflowStore?: GroupWorkflowStore;

  constructor(options: BundledGroupSeederOptions) {
    this.#store = options.store;
    this.#stateDir = path.resolve(options.stateDir);
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    this.#bundledGroupsDir = path.resolve(options.bundledGroupsDir ?? DEFAULT_BUNDLED_GROUPS_DIR);
    this.#reloadPartners = options.reloadPartners;
    this.#listBundledPartners = options.listBundledPartners;
    this.#restoreBundledPartners = options.restoreBundledPartners;
    this.#emitConversationUpserted = options.emitConversationUpserted;
    this.#closeConversationSessions = options.closeConversationSessions;
    this.#workflowStore = options.workflowStore;
  }

  get ledgerPath(): string { return path.join(this.#stateDir, SEEDED_LEDGER_FILE); }
  get bundledGroupsDir(): string { return this.#bundledGroupsDir; }
  setBundledGroupsDir(dir: string): void { this.#bundledGroupsDir = path.resolve(dir); }

  async listTemplates(): Promise<BundledGroupTemplate[]> {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.#bundledGroupsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const templates: BundledGroupTemplate[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const filePath = path.join(this.#bundledGroupsDir, entry.name);
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      const parsed = BundledGroupTemplateSchema.parse(raw);
      const stem = path.basename(entry.name, '.json');
      if (stem !== parsed.id) {
        throw new Error(`Bundled group template "${entry.name}" id "${parsed.id}" does not match filename stem "${stem}".`);
      }
      templates.push(parsed);
    }
    return sortGroupTemplates(templates);
  }

  async listSummaries(): Promise<BundledGroupTemplateSummary[]> {
    const templates = await this.listTemplates();
    const conversations = this.#store.listConversations();
    return templates.map((tpl) => {
      const existing = findMatchingGroupConversation(conversations, tpl.id);
      const installed = Boolean(existing && !existing.trashedAt);
      return {
        id: tpl.id,
        title: tpl.title,
        description: tpl.description,
        replyMode: tpl.replyMode,
        cwdTemplate: tpl.cwdTemplate,
        memberPartnerIds: tpl.members.map((m) => m.partnerId),
        installed,
        conversationId: installed ? existing!.id : null,
      };
    });
  }

  async listBundledGroups(): Promise<ListBundledGroupsResult> {
    return { groups: await this.listSummaries() };
  }

  async seedMissingBundledGroups(): Promise<void> {
    seedCoreDevWorkflowIfMissing(this.#store, this.#workflowStore);
    const templates = await this.listTemplates();
    if (templates.length === 0) return;
    const ledger = this.#readLedger();
    const conversations = this.#store.listConversations();
    let ledgerChanged = false;

    for (const tpl of templates) {
      const existing = findMatchingGroupConversation(conversations, tpl.id);
      if (ledger.seeded[tpl.id]) {
        this.#seedWorkflowIfDeclared(existing, tpl, false);
        continue;
      }
      if (existing) {
        this.#seedWorkflowIfDeclared(existing, tpl, false);
        ledger.seeded[tpl.id] = { seededAt: new Date().toISOString() };
        ledgerChanged = true;
        continue;
      }
      const resolvedMembers = resolveTemplateMembers(this.#store, tpl);
      if (resolvedMembers.length < 2) continue;
      const created = this.#createGroupFromTemplate(tpl, resolvedMembers);
      this.#seedWorkflowIfDeclared(created, tpl, false);
      conversations.push(created);
      ledger.seeded[tpl.id] = { seededAt: new Date().toISOString() };
      ledgerChanged = true;
      this.#emitConversationUpserted(created);
    }
    if (ledgerChanged) this.#writeLedger(ledger);
  }

  async restoreBundledGroups(input?: RestoreBundledGroupsInput): Promise<RestoreBundledGroupsResult> {
    const parsed = this.#parseRestoreInput(input);
    const templates = await this.listTemplates();
    const templateMap = new Map(templates.map((t) => [t.id, t]));
    const bundledIds = templates.map((t) => t.id);
    const targetIds = resolveTargetGroupIds(parsed.groupIds, bundledIds, templateMap);
    const targetTemplates = targetIds.map((id) => templateMap.get(id)!);
    const restoredPartnerIds = parsed.restoreMissingPartners === false
      ? []
      : await this.#restoreMissingTemplatePartners(targetTemplates);

    const overwriteExisting = parsed.overwriteExisting === true;
    const ledger = this.#readLedger();
    const restoredIds: string[] = [];
    const skippedIds: string[] = [];
    let ledgerChanged = false;

    for (const tpl of targetTemplates) {
      const outcome = await this.#restoreSingleGroup(tpl, overwriteExisting, ledger);
      if (outcome.status === 'skipped') skippedIds.push(tpl.id);
      else restoredIds.push(tpl.id);
      if (outcome.ledgerUpdated) ledgerChanged = true;
    }
    if (ledgerChanged) this.#writeLedger(ledger);
    const conversations = this.#store.listConversations().filter((c) => !c.trashedAt);
    return { restoredIds, skippedIds, bundledIds, restoredPartnerIds, conversations };
  }

  #parseRestoreInput(input?: RestoreBundledGroupsInput): RestoreBundledGroupsInput {
    const res = RestoreBundledGroupsInputSchema.safeParse(input ?? {});
    if (res.success) return res.data;
    const msg = res.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw new GroupSettingsError(400, 'VALIDATION_ERROR', msg);
  }

  async #restoreMissingTemplatePartners(templates: readonly BundledGroupTemplate[]): Promise<string[]> {
    const needed = new Set<string>();
    for (const tpl of templates) {
      for (const m of tpl.members) needed.add(canonicalizePartnerId(m.partnerId));
    }
    if (needed.size === 0) return [];
    const bundledPartners = await this.#listBundledPartners();
    const summaryById = new Map(bundledPartners.items.map((item) => [item.id, item]));
    const missingBundledIds: string[] = [];
    for (const id of needed) {
      const summary = summaryById.get(id);
      if (!summary) continue;
      if (!this.#store.getPartner(id) || !summary.installed) missingBundledIds.push(id);
    }
    if (missingBundledIds.length === 0) return [];
    const outcome = await this.#restoreBundledPartners({ partnerIds: missingBundledIds, overwriteExisting: false });
    await this.#reloadPartners();
    return [...outcome.restoredIds];
  }

  async #restoreSingleGroup(
    tpl: BundledGroupTemplate,
    overwriteExisting: boolean,
    ledger: SeededBundledGroupsLedger,
  ): Promise<{ status: 'restored' | 'skipped'; ledgerUpdated: boolean }> {
    const existing = findMatchingGroupConversation(this.#store.listConversations(), tpl.id);
    if (existing && !existing.trashedAt && !overwriteExisting) {
      const updated = this.#markLedgerIfMissing(ledger, tpl.id);
      return { status: 'skipped', ledgerUpdated: updated };
    }
    const resolvedMembers = resolveTemplateMembers(this.#store, tpl);
    if (resolvedMembers.length < 2) {
      throw new GroupSettingsError(
        400,
        'BAD_REQUEST',
        `Bundled group "${tpl.id}" requires at least 2 installed non-guide partners.`,
      );
    }
    let conversation: ConversationRecord;
    if (!existing) conversation = this.#createGroupFromTemplate(tpl, resolvedMembers);
    else if (existing.trashedAt) conversation = await this.#untrashGroup(existing, tpl, resolvedMembers, overwriteExisting);
    else conversation = await this.#syncOverwriteGroup(existing, tpl, resolvedMembers);

    this.#seedWorkflowIfDeclared(conversation, tpl, overwriteExisting);
    this.#emitConversationUpserted(conversation);
    ledger.seeded[tpl.id] = { seededAt: new Date().toISOString() };
    return { status: 'restored', ledgerUpdated: true };
  }

  #seedWorkflowIfDeclared(
    conversation: ConversationRecord | undefined,
    tpl: BundledGroupTemplate,
    overwriteExisting: boolean,
  ): void {
    if (!this.#workflowStore || !tpl.defaultWorkflow || !conversation || conversation.trashedAt) return;
    ensureWorkflowSeeded(this.#workflowStore, conversation.id, tpl.defaultWorkflow, overwriteExisting);
  }

  #markLedgerIfMissing(ledger: SeededBundledGroupsLedger, id: string): boolean {
    if (ledger.seeded[id]) return false;
    ledger.seeded[id] = { seededAt: new Date().toISOString() };
    return true;
  }

  #createGroupFromTemplate(tpl: BundledGroupTemplate, resolvedMembers: readonly ResolvedMember[]): ConversationRecord {
    const id = buildBundledConversationId(tpl.id);
    const now = new Date().toISOString();
    const cwd = ensureGroupDedicatedWorkspaceDir(this.#stateDir, id);
    const extraDirs = resolveBundledGroupExtraDirs(tpl, this.#workspaceRoot, cwd);
    const members: ConversationMemberRecord[] = resolvedMembers.map((m, position) => ({
      conversationId: id, partnerId: m.partnerId, harness: m.harness, role: m.role, position, lastSeenSeq: 0,
    }));
    return this.#store.createConversation({
      id,
      kind: 'group',
      title: tpl.title,
      replyMode: tpl.replyMode,
      cwd,
      keepAlive: true,
      members,
      meta: { bundledGroupId: tpl.id, ...(extraDirs.length > 0 ? { extraDirs } : {}) },
      archivedAt: null,
      trashedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  async #syncOverwriteGroup(
    existing: ConversationRecord,
    tpl: BundledGroupTemplate,
    resolvedMembers: readonly ResolvedMember[],
  ): Promise<ConversationRecord> {
    const resolvedCwd = ensureGroupDedicatedWorkspaceDir(this.#stateDir, existing.id);
    const extraDirs = resolveBundledGroupExtraDirs(tpl, this.#workspaceRoot, resolvedCwd);
    const targetIds = new Set(resolvedMembers.map((m) => m.partnerId));
    const removedAny = existing.members.some((m) => !targetIds.has(m.partnerId));
    if (this.#closeConversationSessions && (existing.cwd !== resolvedCwd || removedAny)) {
      await this.#closeConversationSessions(existing.id);
    }
    return this.#store.withTransaction(() => {
      this.#store.updateConversation(existing.id, {
        title: tpl.title,
        replyMode: tpl.replyMode,
        cwd: resolvedCwd,
        meta: { bundledGroupId: tpl.id, extraDirs: extraDirs.length > 0 ? extraDirs : null },
        trashed: false,
      });
      this.#replaceGroupMembersInTx(existing.id, existing.members, resolvedMembers);
      this.#store.touchConversation(existing.id);
      return this.#store.getConversation(existing.id)!;
    });
  }

  async #untrashGroup(
    existing: ConversationRecord,
    tpl: BundledGroupTemplate,
    resolvedMembers: readonly ResolvedMember[],
    overwriteExisting: boolean,
  ): Promise<ConversationRecord> {
    if (overwriteExisting) return this.#syncOverwriteGroup(existing, tpl, resolvedMembers);
    return this.#store.withTransaction(() => {
      this.#store.updateConversation(existing.id, { trashed: false, meta: { bundledGroupId: tpl.id } });
      this.#appendMissingMembersInTx(existing.id, existing.members, resolvedMembers);
      this.#store.touchConversation(existing.id);
      return this.#store.getConversation(existing.id)!;
    });
  }

  #replaceGroupMembersInTx(
    conversationId: string,
    existingMembers: readonly ConversationMemberRecord[],
    resolvedMembers: readonly ResolvedMember[],
  ): void {
    const existingMap = new Map(existingMembers.map((m) => [m.partnerId, m]));
    const targetIds = new Set(resolvedMembers.map((m) => m.partnerId));
    for (const prev of existingMembers) {
      if (!targetIds.has(prev.partnerId)) {
        this.#store.db
          .prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND partner_id = ?')
          .run(conversationId, prev.partnerId);
      }
    }
    for (let pos = 0; pos < resolvedMembers.length; pos += 1) {
      const target = resolvedMembers[pos];
      if (existingMap.has(target.partnerId)) {
        this.#store.db
          .prepare('UPDATE conversation_members SET harness = ?, role = ?, position = ? WHERE conversation_id = ? AND partner_id = ?')
          .run(target.harness, target.role, pos, conversationId, target.partnerId);
      } else {
        this.#store.db
          .prepare(
            'INSERT INTO conversation_members (conversation_id, partner_id, harness, role, position, last_seen_seq) VALUES (?, ?, ?, ?, ?, 0)',
          )
          .run(conversationId, target.partnerId, target.harness, target.role, pos);
      }
    }
  }

  #appendMissingMembersInTx(
    conversationId: string,
    existingMembers: readonly ConversationMemberRecord[],
    resolvedMembers: readonly ResolvedMember[],
  ): void {
    const existingIds = new Set(existingMembers.map((m) => m.partnerId));
    let hasLead = existingMembers.some((m) => m.role === 'lead');
    let nextPos = existingMembers.reduce((max, m) => Math.max(max, m.position), -1) + 1;
    for (const target of resolvedMembers) {
      if (existingIds.has(target.partnerId)) continue;
      const role: MemberRole = target.role === 'lead' && !hasLead ? 'lead' : 'specialist';
      if (role === 'lead') hasLead = true;
      this.#store.db
        .prepare(
          'INSERT INTO conversation_members (conversation_id, partner_id, harness, role, position, last_seen_seq) VALUES (?, ?, ?, ?, ?, 0)',
        )
        .run(conversationId, target.partnerId, target.harness, role, nextPos);
      nextPos += 1;
    }
  }

  #readLedger(): SeededBundledGroupsLedger {
    try {
      const raw = JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8')) as Partial<SeededBundledGroupsLedger>;
      const seeded: Record<string, SeededGroupEntry> = {};
      if (raw && typeof raw.seeded === 'object' && raw.seeded !== null) {
        for (const [id, entry] of Object.entries(raw.seeded)) {
          if (entry && typeof entry.seededAt === 'string') seeded[id] = { seededAt: entry.seededAt };
        }
      }
      return { version: 1, seeded };
    } catch {
      return { version: 1, seeded: {} };
    }
  }

  #writeLedger(ledger: SeededBundledGroupsLedger): void {
    fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
    fs.writeFileSync(this.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  }
}
