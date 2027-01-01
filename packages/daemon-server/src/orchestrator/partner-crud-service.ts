/**
 * Purpose: Writable Folder-per-Partner CRUD service with compilation sync and built-in partner protection.
 * Context: Powers GET /api/partners/:id/detail, POST /api/partners, PUT /api/partners/:id, and DELETE /api/partners/:id.
 * Exports/Usage: Export PartnerCrudService and PartnerCrudServiceOptions from './partner-crud-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, and ./session-pool.ts.
 */
import { buildManifestObject, buildPartnerManifestRecord, updatedPartnerFiles } from './partner-manifest-fields.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultBuiltInArtifact,
  isMbotControlAuthorized,
  loadPartnerSourceBundle,
} from '@multiagent/agent-bridge';
import {
  PartnerIdSchema,
  PartnerMcpConfigSchema,
  type HarnessId,
  type PartnerMcpConfig,
  type PartnerSourceBundle,
} from '@multiagent/agent-bridge/contracts';
import {
  RestoreBundledPartnersInputSchema,
  UpsertPartnerWithGrantsInputSchema,
  type DeletePartnerResult,
  type ListBundledPartnersResult,
  type PartnerDetailWithGrantsRecord,
  type PartnerSkillSummary,
  type RestoreBundledPartnersInput,
  type RestoreBundledPartnersResult,
  type UpsertPartnerWithGrantsInput,
} from '../contracts.ts';
import { ConversationMemberStore } from '../db/conversation-member-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { resolvePartnerEffectiveAvatar } from '../media/avatar-value.ts';
import type { MediaService } from '../media/media-service.ts';
import type { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import { resolveEnabledPartnerSkillIds, syncPartnerBotSkillSymlinks } from '../capabilities/index.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export interface PartnerCrudServiceOptions {
  store: DaemonSqliteStore;
  sessionPool: PartnerSessionPool;
  settingsStore?: WorkbenchSettingsStore;
  mediaService?: MediaService;
  emitStreamEvent?: StreamEmitter;
}

class PartnerCrudError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PartnerCrudError';
    this.status = status;
    this.code = code;
  }
}

interface PartnerFileBackup {
  manifest: string;
  soul: string;
  mcp: string | null;
}

function isBuiltInPartner(partnerId: string): boolean {
  return canonicalizePartnerId(partnerId) === 'default';
}

function assertWritablePartnerId(partnerId: string): string {
  const id = canonicalizePartnerId(assertValidPartnerId(partnerId));
  if (id === 'memory-curator') throw new PartnerCrudError(400, 'INTERNAL_PARTNER_FORBIDDEN', 'Protected system partner.');
  return id;
}

function assertValidPartnerId(partnerId: string): string {
  const parsed = PartnerIdSchema.safeParse(partnerId);
  if (!parsed.success) {
    throw new PartnerCrudError(400, 'VALIDATION_ERROR', `Invalid partnerId "${partnerId}".`);
  }
  return parsed.data;
}

function hasManifestSync(dirPath: string): boolean {
  try {
    return fs.statSync(path.join(dirPath, 'manifest.json')).isFile();
  } catch {
    return false;
  }
}

function resolvePartnerLocation(
  partnerId: string,
  partnersRootDir: string,
  statePartnersDir: string,
): { partnerDir: string; sourceOrigin: 'workspace' | 'imported' } | undefined {
  const workspaceDir = path.join(partnersRootDir, partnerId);
  if (hasManifestSync(workspaceDir)) return { partnerDir: workspaceDir, sourceOrigin: 'workspace' };
  const importedDir = path.join(statePartnersDir, partnerId);
  if (hasManifestSync(importedDir)) return { partnerDir: importedDir, sourceOrigin: 'imported' };
  return undefined;
}

function extractSkillDescription(skillMdPath: string): string | undefined {
  if (!fs.existsSync(skillMdPath)) return undefined;
  const raw = fs.readFileSync(skillMdPath, 'utf8');
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
    if (descMatch) return descMatch[1].trim().replace(/^['"]|['"]$/g, '');
  }
  const body = fmMatch ? raw.slice(fmMatch[0].length) : raw;
  const line = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith('#'));
  return line ? line.slice(0, 160) : undefined;
}

function collectMountedSkills(bundle: PartnerSourceBundle, sharedSkillsRootDir?: string): PartnerSkillSummary[] {
  const result: PartnerSkillSummary[] = [];
  const seen = new Set<string>();
  for (const [name, dirPath] of Object.entries(bundle.privateSkillDirs).sort(([a], [b]) => a.localeCompare(b))) {
    seen.add(name);
    result.push({ name, relativePath: `skills/${name}/SKILL.md`, description: extractSkillDescription(path.join(dirPath, 'SKILL.md')) });
  }
  for (const entry of bundle.manifest.skills) {
    const skillName = entry.startsWith('shared:') ? entry.slice('shared:'.length) : entry;
    if (seen.has(entry) || seen.has(skillName) || !sharedSkillsRootDir) continue;
    const sharedSkillMd = path.join(sharedSkillsRootDir, skillName, 'SKILL.md');
    if (fs.existsSync(sharedSkillMd)) {
      seen.add(entry);
      result.push({ name: entry, relativePath: `shared/${skillName}/SKILL.md`, description: extractSkillDescription(sharedSkillMd) });
    }
  }
  return result;
}

function builtInModelFields(existing: ReturnType<DaemonSqliteStore['getPartner']>, defaultHarness: HarnessId) {
  return {
    ...(existing?.passiveModels ? { passiveModels: { ...existing.passiveModels } } : {}),
    defaultHarness,
    ...(existing?.defaultModel ? { defaultModel: existing.defaultModel } : { defaultModel: 'claude-sonnet-4-6' }),
    ...(existing?.defaultPermissionMode ? { defaultPermissionMode: existing.defaultPermissionMode } : {}),
  };
}

function buildBuiltInPartnerDetail(partnerId: string, store: DaemonSqliteStore): PartnerDetailWithGrantsRecord {
  const id = canonicalizePartnerId(partnerId);
  const existing = store.getPartner(id);
  const defaultHarness: HarnessId = existing?.defaultHarness ?? 'agy';
  const artifact = createDefaultBuiltInArtifact({ partnerId: id, harness: defaultHarness, useDefaultAgent: true });
  return {
    id,
    builtIn: true,
    readOnly: false,
    sourceOrigin: 'builtin',
    defaultHarness,
    runtimeEpochSha256: existing?.runtimeEpochSha256 ?? artifact.snapshot.runtimeEpochSha256,
    manifest: {
      id,
      name: existing?.name ?? 'MBot',
      description: existing?.description ?? dt('orchestrator.defaultPartnerDescription'),
      modelTier: existing?.modelTier ?? 'inherit',
      ...builtInModelFields(existing, defaultHarness),
      mainAgent: true,
      subagent: false,
      mbotControlEnabled: isMbotControlAuthorized({ partnerId: id, mbotControlEnabled: existing?.mbotControlEnabled }),
      avatar: resolvePartnerEffectiveAvatar(id, existing?.avatar),
      ...(existing?.avatarColor ? { avatarColor: existing.avatarColor } : {}),
      nativeTools: existing?.allowedTools ?? [],
      skills: existing?.skills ?? [],
      mcpServers: existing?.mcpServers ?? [],
    },
    soulMarkdown: '',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };
}

function writePartnerFiles(
  partnerDir: string,
  manifest: ReturnType<typeof buildManifestObject>,
  soulMarkdown: string,
  mcpConfig: PartnerMcpConfig,
): void {
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(path.join(partnerDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const normalizedSoul = soulMarkdown.endsWith('\n') ? soulMarkdown : `${soulMarkdown}\n`;
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), normalizedSoul, 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'mcp.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8');
}

function snapshotPartnerFiles(partnerDir: string): PartnerFileBackup {
  const mcpPath = path.join(partnerDir, 'mcp.json');
  return {
    manifest: fs.readFileSync(path.join(partnerDir, 'manifest.json'), 'utf8'),
    soul: fs.readFileSync(path.join(partnerDir, 'SOUL.md'), 'utf8'),
    mcp: fs.existsSync(mcpPath) ? fs.readFileSync(mcpPath, 'utf8') : null,
  };
}

function restorePartnerFiles(partnerDir: string, backup: PartnerFileBackup): void {
  fs.writeFileSync(path.join(partnerDir, 'manifest.json'), backup.manifest, 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), backup.soul, 'utf8');
  const mcpPath = path.join(partnerDir, 'mcp.json');
  if (backup.mcp !== null) fs.writeFileSync(mcpPath, backup.mcp, 'utf8');
  else if (fs.existsSync(mcpPath)) fs.rmSync(mcpPath, { force: true });
}

function cleanupCompiledArtifacts(
  compiledRootDir: string,
  runtimeAgyDir: string,
  runtimeClaudeDir: string,
  partnerId: string,
): void {
  fs.rmSync(path.join(compiledRootDir, `${partnerId}.md`), { force: true });
  fs.rmSync(path.join(compiledRootDir, 'skills', partnerId), { recursive: true, force: true });
  fs.rmSync(path.join(compiledRootDir, 'claude-agents', `${partnerId}.md`), { force: true });
  fs.rmSync(path.join(runtimeAgyDir, '.agents', 'agents', `${partnerId}.md`), { force: true });
  fs.rmSync(path.join(runtimeAgyDir, 'partners', partnerId), { recursive: true, force: true });
  fs.rmSync(path.join(runtimeClaudeDir, 'prompts', `${partnerId}.md`), { force: true });
  fs.rmSync(path.join(runtimeClaudeDir, 'rosters', `${partnerId}.json`), { force: true });
}

export class PartnerCrudService {
  readonly #store: DaemonSqliteStore;
  readonly #memberStore: ConversationMemberStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #settingsStore?: WorkbenchSettingsStore;
  readonly #mediaService?: MediaService;
  readonly #emitStreamEvent?: StreamEmitter;

  constructor(options: PartnerCrudServiceOptions) {
    this.#store = options.store;
    this.#memberStore = new ConversationMemberStore(options.store);
    this.#sessionPool = options.sessionPool;
    this.#settingsStore = options.settingsStore;
    this.#mediaService = options.mediaService;
    this.#emitStreamEvent = options.emitStreamEvent;
  }
  async getPartnerDetail(partnerId: string): Promise<PartnerDetailWithGrantsRecord> {
    const id = canonicalizePartnerId(assertValidPartnerId(partnerId));
    const registry = this.#sessionPool.registry;
    let loc = resolvePartnerLocation(id, registry.partnersRootDir, registry.statePartnersDir);
    if (!loc && id === 'default') {
      await registry.ensureDefaultPartnerSeeded();
      loc = resolvePartnerLocation(id, registry.partnersRootDir, registry.statePartnersDir);
    }
    if (!loc) {
      if (isBuiltInPartner(id)) return buildBuiltInPartnerDetail(id, this.#store);
      throw new PartnerCrudError(404, 'NOT_FOUND', `Partner not found: ${id}`);
    }

    const bundle = await loadPartnerSourceBundle(loc.partnerDir);
    const rawSoul = fs.readFileSync(path.join(loc.partnerDir, 'SOUL.md'), 'utf8');
    const reg = this.#store.getPartner(id) ?? (await registry.syncPartner(id));
    return {
      id,
      builtIn: isBuiltInPartner(id),
      readOnly: false,
      sourceOrigin: loc.sourceOrigin,
      sourceDir: loc.partnerDir,
      defaultHarness: reg.defaultHarness,
      runtimeEpochSha256: reg.runtimeEpochSha256,
      manifest: buildPartnerManifestRecord(bundle.manifest),
      soulMarkdown: rawSoul,
      mcpConfig: { servers: { ...bundle.mcpConfig.servers } },
      mountedSkills: collectMountedSkills(bundle, registry.sharedSkillsRootDir),
    };
  }

  #newPartnerFiles(id: string, parsed: UpsertPartnerWithGrantsInput) {
    const mcpConfig = PartnerMcpConfigSchema.parse({ servers: parsed.mcpConfig?.servers ?? {} });
    const baseInput =
      parsed.defaultPermissionMode === undefined && this.#settingsStore
        ? { ...parsed, defaultPermissionMode: this.#settingsStore.getSettings().defaultPartnerPermissionMode }
        : parsed;
    const effectiveInput = { ...baseInput, mbotControlEnabled: parsed.mbotControlEnabled ?? false };
    const manifest = buildManifestObject(id, effectiveInput, mcpConfig.servers, parsed.skills ?? [], parsed.tags, parsed.skillGrants, parsed.delegatesTo);
    return { manifest, mcpConfig };
  }

  #checkNewPartner(id: string, workspaceDir: string) {
    if (isBuiltInPartner(id) || fs.existsSync(workspaceDir) || fs.existsSync(path.join(this.#sessionPool.registry.statePartnersDir, id)) || this.#store.getPartner(id)) {
      throw new PartnerCrudError(409, 'CONFLICT', `Partner already exists: ${id}`);
    }
  }

  async createPartner(input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord> {
    const parsed = UpsertPartnerWithGrantsInputSchema.parse(input);
    if (!parsed.id) throw new PartnerCrudError(400, 'VALIDATION_ERROR', 'Partner id is required when creating a partner.');
    const id = assertWritablePartnerId(parsed.id);
    const registry = this.#sessionPool.registry;
    const workspaceDir = path.join(registry.partnersRootDir, id);
    this.#checkNewPartner(id, workspaceDir);
    const { manifest, mcpConfig } = this.#newPartnerFiles(id, parsed);
    writePartnerFiles(workspaceDir, manifest, parsed.soulMarkdown, mcpConfig);
    try {
      await loadPartnerSourceBundle(workspaceDir);
      syncPartnerBotSkillSymlinks(registry.stateDir, workspaceDir, resolveEnabledPartnerSkillIds(manifest));
      await this.#sessionPool.invalidatePartnerCache(id, false);
      const targetHarness: HarnessId = parsed.defaultHarness ?? 'agy';
      await registry.syncPartner(id, targetHarness);
      await registry.reloadPartners();
      await registry.syncPartner(id, targetHarness);
      this.#mediaService?.syncPartnerAvatarRef(id, manifest.avatar ?? null);
    } catch (error) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      if (error instanceof PartnerCrudError) throw error;
      throw new PartnerCrudError(400, 'VALIDATION_ERROR', error instanceof Error ? error.message : String(error));
    }
    return this.getPartnerDetail(id);
  }

  async #resolveWritableLocation(id: string) {
    const registry = this.#sessionPool.registry;
    let loc = resolvePartnerLocation(id, registry.partnersRootDir, registry.statePartnersDir);
    if (!loc && id === 'default') {
      await registry.ensureDefaultPartnerSeeded();
      loc = resolvePartnerLocation(id, registry.partnersRootDir, registry.statePartnersDir);
    }
    if (!loc) throw new PartnerCrudError(404, 'NOT_FOUND', `Partner not found: ${id}`);
    return loc;
  }

  #updatedHarness(id: string, parsed: UpsertPartnerWithGrantsInput, existing: PartnerSourceBundle) {
    const targetHarness: HarnessId =
      parsed.defaultHarness ?? existing.manifest.defaultHarness ?? this.#store.getPartner(id)?.defaultHarness ?? 'agy';
    return targetHarness;
  }

  async updatePartner(partnerId: string, input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord> {
    const id = assertWritablePartnerId(partnerId);
    const parsed = UpsertPartnerWithGrantsInputSchema.parse(input);
    if (parsed.id !== undefined && canonicalizePartnerId(parsed.id) !== id) {
      throw new PartnerCrudError(400, 'VALIDATION_ERROR', `Body id "${parsed.id}" does not match route partner "${id}".`);
    }

    const registry = this.#sessionPool.registry;
    const loc = await this.#resolveWritableLocation(id);
    const existing = await loadPartnerSourceBundle(loc.partnerDir);
    const { manifest, nextMcp } = updatedPartnerFiles(id, parsed, existing);
    const backup = snapshotPartnerFiles(loc.partnerDir);
    writePartnerFiles(loc.partnerDir, manifest, parsed.soulMarkdown, nextMcp);
    try {
      await loadPartnerSourceBundle(loc.partnerDir);
    } catch (error) {
      restorePartnerFiles(loc.partnerDir, backup);
      throw new PartnerCrudError(400, 'VALIDATION_ERROR', error instanceof Error ? error.message : String(error));
    }

    syncPartnerBotSkillSymlinks(registry.stateDir, loc.partnerDir, resolveEnabledPartnerSkillIds(manifest));
    await this.#sessionPool.invalidatePartnerCache(id, false);
    await this.#sessionPool.invalidateIdleDependents(id);
    const targetHarness = this.#updatedHarness(id, parsed, existing);
    await registry.syncPartner(id, targetHarness);
    await registry.reloadPartners();
    await registry.syncPartner(id, targetHarness);
    this.#mediaService?.syncPartnerAvatarRef(id, manifest.avatar ?? null);
    return this.getPartnerDetail(id);
  }
  async deletePartner(partnerId: string): Promise<DeletePartnerResult> {
    const id = assertWritablePartnerId(partnerId);
    if (isBuiltInPartner(id)) {
      throw new PartnerCrudError(400, 'BUILTIN_PARTNER_PROTECTED', `Built-in partner "${id}" cannot be deleted.`);
    }
    const registry = this.#sessionPool.registry;
    const loc = resolvePartnerLocation(id, registry.partnersRootDir, registry.statePartnersDir);
    if (!loc) throw new PartnerCrudError(404, 'NOT_FOUND', `Partner not found: ${id}`);

    await this.#sessionPool.invalidatePartnerCache(id, true);
    await this.#sessionPool.invalidateIdleDependents(id);
    fs.rmSync(loc.partnerDir, { recursive: true, force: true });
    const compiledRoot = registry.compiledRootDir ?? path.join(registry.workspaceRoot, '.bridge', 'compiled-partners');
    cleanupCompiledArtifacts(compiledRoot, registry.runtimeAgyDir, registry.runtimeClaudeDir, id);
    const affected = this.#memberStore.removePartnerFromAllConversations(id);
    this.#store.deletePartner(id);
    this.#mediaService?.clearPartnerAvatarRef(id);
    await registry.reloadPartners();
    for (const conv of affected) {
      this.#sessionPool.blackboardStore.deleteCursor(conv.id, id);
      this.#emitStreamEvent?.({
        conversationId: conv.id,
        payload: { type: 'conversation_upserted', conversation: conv },
      });
    }
    return { deleted: true, partnerId: id, deletedId: id };
  }

  async listBundledPartners(): Promise<ListBundledPartnersResult> {
    return { items: await this.#sessionPool.registry.bundledSeeder.listSummaries() };
  }

  async restoreBundledPartners(input?: RestoreBundledPartnersInput): Promise<RestoreBundledPartnersResult> {
    const parsed = RestoreBundledPartnersInputSchema.parse(input ?? {});
    const registry = this.#sessionPool.registry;
    const outcome = await registry.bundledSeeder.restoreBundledPartners(parsed);
    for (const id of outcome.restoredIds) {
      registry.invalidatePartner(id);
      await this.#sessionPool.invalidatePartnerCache(id, false);
      await this.#sessionPool.invalidateIdleDependents(id);
    }
    const partners = await registry.reloadPartners();
    return { ...outcome, partners };
  }
}
