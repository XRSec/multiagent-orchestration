/**
 * Purpose: Facade delegation helpers for dual-pool skills listing, read-only import, and partner symlink binding.
 * Context: Keeps MbotDaemonService (orchestrator/index.ts) within the 500-line limit while resolving partnerDir and cwd.
 * Exports/Usage: Export listDiscoveredSkillEntries, importDiscoveredSkillEntry, upsertCapabilitySkillEntry, importLocalCapabilitiesEntry.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./gemini-skill-discovery.ts, ./bot-skill-pool.ts, and ./registry-service.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveEnabledPartnerSkillIds,
  syncPartnerBotSkillSymlinks,
} from './bot-skill-pool.ts';
import {
  discoverMergedSkills,
  safeRealpath,
  type DiscoveredSkillSummary,
} from './gemini-skill-discovery.ts';
import {
  exportSkillArchiveFromRegistry,
  importLocalCapabilities,
  importSkillArchiveToRegistry,
  type ExportSkillArchiveResult,
  type SkillSummaryWithShards,
} from './local-importer.ts';
import { assertSafeCapabilityId, type CapabilityRegistryService } from './registry-service.ts';
import { discoverSkillProgressiveShards, type SkillProgressiveShards } from './skill-archive-codec.ts';
import type {
  CapabilityProbePaths,
  ImportCapabilitiesInput,
  ImportCapabilitiesResult,
  SelfOwnedSkillSummary,
  SkillPoolKind,
} from './types.ts';

export type DiscoveredSkillSummaryWithShards = DiscoveredSkillSummary & SkillProgressiveShards;

export interface CompactSkillManifestEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly skillMdPath: string;
}

export interface ImportSkillArchiveParams {
  readonly archiveBuffer: Buffer;
  readonly filename?: string;
  readonly skillId?: string;
  readonly overwrite?: boolean;
  readonly pool?: SkillPoolKind;
  readonly partnerId?: string;
}

export interface ExportSkillArchiveParams {
  readonly id: string;
  readonly pool?: SkillPoolKind;
  readonly wrapInRootDir?: boolean;
}

export interface CapabilityDiscoveryContext {
  readonly stateDir: string;
  readonly capabilityRegistry: CapabilityRegistryService;
  readonly registry: {
    readonly partnersRootDir: string;
    readonly statePartnersDir: string;
    readonly workspaceRoot: string;
    invalidatePartner?: (partnerId: string) => void;
    syncPartner?: (partnerId: string) => Promise<unknown>;
    reloadPartners?: () => Promise<unknown>;
  };
}

export interface ListDiscoveredSkillsQuery {
  readonly cwd?: string;
  readonly partnerId?: string;
}

export interface ImportDiscoveredSkillParams {
  readonly id: string;
  readonly sourceDir: string;
  readonly cwd?: string;
  readonly partnerId?: string;
  readonly pool?: SkillPoolKind;
}

export interface UpsertCapabilitySkillParams {
  readonly id: string;
  readonly content: string;
  readonly pool?: SkillPoolKind;
  readonly partnerId?: string;
}

const SAFE_PARTNER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

function canonicalizeId(raw: string): string {
  const trimmed = raw.trim();
  return trimmed === 'default-agy' || trimmed === 'default-claude' ? 'default' : trimmed;
}

function expandHomePrefix(raw: string): string {
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function resolveEffectiveCwd(defaultWorkspaceRoot: string, rawCwd?: string): string {
  const trimmed = rawCwd?.trim();
  if (!trimmed) return defaultWorkspaceRoot;
  if (trimmed.includes('\0')) throw new Error('Invalid cwd parameter.');
  return path.resolve(defaultWorkspaceRoot, expandHomePrefix(trimmed));
}

function hasPartnerMarker(dirPath: string): boolean {
  try {
    if (fs.statSync(path.join(dirPath, 'manifest.json')).isFile()) return true;
  } catch { /* ignore */ }
  try {
    return fs.statSync(path.join(dirPath, 'skills')).isDirectory();
  } catch {
    return false;
  }
}

function resolvePartnerDir(ctx: CapabilityDiscoveryContext, rawPartnerId?: string): string | undefined {
  const trimmed = rawPartnerId?.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('\0') || !SAFE_PARTNER_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid partnerId "${rawPartnerId}".`);
  }
  const candidates = trimmed === 'default-agy' || trimmed === 'default-claude' ? [trimmed, 'default'] : [trimmed];
  const roots = [ctx.registry.partnersRootDir, ctx.registry.statePartnersDir];
  for (const id of candidates) {
    for (const root of roots) {
      const candidateDir = path.join(root, id);
      if (hasPartnerMarker(candidateDir)) return candidateDir;
    }
  }
  return undefined;
}

function bindSkillToPartnerManifestSync(
  ctx: CapabilityDiscoveryContext,
  rawPartnerId: string,
  skillId: string,
  targetPool: SkillPoolKind,
): string {
  const partnerId = canonicalizeId(rawPartnerId);
  const partnerDir = resolvePartnerDir(ctx, partnerId);
  if (!partnerDir) throw new Error(`Partner not found: ${partnerId}`);
  const manifestPath = path.join(partnerDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    skills?: string[];
    skillGrants?: Record<string, { enabled: boolean; pinned?: boolean }>;
  };
  const skills = Array.isArray(manifest.skills) ? [...manifest.skills] : [];
  if (!skills.includes(skillId)) skills.push(skillId);
  const nextGrants = {
    ...(manifest.skillGrants ?? {}),
    [skillId]: { ...(manifest.skillGrants?.[skillId] ?? {}), enabled: true },
  };
  manifest.skills = skills;
  manifest.skillGrants = nextGrants;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (targetPool === 'bot') {
    syncPartnerBotSkillSymlinks(ctx.stateDir, partnerDir, resolveEnabledPartnerSkillIds(manifest));
  }
  ctx.registry.invalidatePartner?.(partnerId);
  return partnerId;
}

export function projectCompactSkillManifestEntries(
  entries: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly skillMdPath: string;
  }>,
): CompactSkillManifestEntry[] {
  return [...entries]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      skillMdPath: entry.skillMdPath,
    }));
}

export async function listDiscoveredSkillEntries(
  ctx: CapabilityDiscoveryContext,
  query?: ListDiscoveredSkillsQuery,
): Promise<DiscoveredSkillSummaryWithShards[]> {
  const cwd = resolveEffectiveCwd(ctx.registry.workspaceRoot, query?.cwd);
  const partnerDir = resolvePartnerDir(ctx, query?.partnerId);
  const entries = discoverMergedSkills({
    cwd,
    stateDir: ctx.stateDir,
    ...(partnerDir ? { partnerDir } : {}),
  });
  return entries.map((entry) => ({
    ...entry,
    ...discoverSkillProgressiveShards(entry.sourceDir),
  }));
}

export async function importDiscoveredSkillEntry(
  ctx: CapabilityDiscoveryContext,
  input: ImportDiscoveredSkillParams,
): Promise<SkillSummaryWithShards> {
  const safeId = assertSafeCapabilityId(input.id);
  if (input.sourceDir.includes('\0')) throw new Error('Invalid sourceDir parameter.');
  const cwd = resolveEffectiveCwd(ctx.registry.workspaceRoot, input.cwd);
  const partnerDir = resolvePartnerDir(ctx, input.partnerId);
  const discovered = discoverMergedSkills({
    cwd,
    stateDir: ctx.stateDir,
    ...(partnerDir ? { partnerDir } : {}),
  });
  const requestedRealDir = safeRealpath(input.sourceDir);
  if (!requestedRealDir) {
    throw new Error(`Invalid sourceDir "${input.sourceDir}": directory not found or unreadable.`);
  }
  const matched = discovered.find(
    (entry) => entry.id === safeId && safeRealpath(entry.sourceDir) === requestedRealDir,
  );
  if (!matched) {
    if (discovered.some((entry) => entry.id === safeId)) {
      throw new Error(`Invalid sourceDir for skill "${safeId}": does not match any discovered entry.`);
    }
    throw new Error(`Discovered skill not found: ${safeId}`);
  }
  const targetPool: SkillPoolKind = input.pool ?? 'global';
  const poolRoot = targetPool === 'bot' ? ctx.capabilityRegistry.botSkillsDir : ctx.capabilityRegistry.skillsDir;
  const targetRealDir = safeRealpath(path.join(poolRoot, safeId));
  let summary: SelfOwnedSkillSummary | undefined;
  if (targetRealDir && targetRealDir === requestedRealDir) {
    summary = ctx.capabilityRegistry.listSkills(targetPool).find((s) => s.id === safeId);
  }
  if (!summary) {
    summary = ctx.capabilityRegistry.importSkillDir(safeId, matched.sourceDir, {
      source: matched.source,
      pool: targetPool,
    });
  }
  if (input.partnerId?.trim() && input.pool !== undefined) {
    const partnerId = bindSkillToPartnerManifestSync(ctx, input.partnerId, safeId, targetPool);
    await ctx.registry.syncPartner?.(partnerId);
    await ctx.registry.reloadPartners?.();
  }
  return {
    ...summary,
    ...discoverSkillProgressiveShards(path.dirname(summary.filePath)),
  };
}

export function upsertCapabilitySkillEntry(
  ctx: CapabilityDiscoveryContext,
  input: UpsertCapabilitySkillParams,
): SkillSummaryWithShards {
  const targetPool: SkillPoolKind = input.pool ?? 'global';
  const summary = ctx.capabilityRegistry.upsertSkill(input.id, input.content, { pool: targetPool });
  if (input.partnerId?.trim()) {
    const partnerId = bindSkillToPartnerManifestSync(ctx, input.partnerId, summary.id, targetPool);
    void ctx.registry.syncPartner?.(partnerId).then(() => ctx.registry.reloadPartners?.()).catch(() => {});
  }
  return {
    ...summary,
    ...discoverSkillProgressiveShards(path.dirname(summary.filePath)),
  };
}

export async function importSkillArchiveEntry(
  ctx: CapabilityDiscoveryContext,
  input: ImportSkillArchiveParams,
): Promise<SkillSummaryWithShards> {
  const targetPool: SkillPoolKind = input.pool ?? 'global';
  const summary = importSkillArchiveToRegistry(ctx.capabilityRegistry, input.archiveBuffer, {
    filename: input.filename,
    skillId: input.skillId,
    overwrite: input.overwrite,
    pool: targetPool,
  });
  if (input.partnerId?.trim()) {
    const partnerId = bindSkillToPartnerManifestSync(ctx, input.partnerId, summary.id, targetPool);
    await ctx.registry.syncPartner?.(partnerId);
    await ctx.registry.reloadPartners?.();
  }
  return summary;
}

export function exportSkillArchiveEntry(
  ctx: Pick<CapabilityDiscoveryContext, 'capabilityRegistry'>,
  input: ExportSkillArchiveParams,
): ExportSkillArchiveResult {
  return exportSkillArchiveFromRegistry(ctx.capabilityRegistry, input.id, {
    pool: input.pool,
    wrapInRootDir: input.wrapInRootDir,
  });
}

export function importLocalCapabilitiesEntry(
  ctx: CapabilityDiscoveryContext,
  input?: ImportCapabilitiesInput,
  probePaths?: CapabilityProbePaths,
): ImportCapabilitiesResult {
  const targetPool: SkillPoolKind = input?.pool ?? 'global';
  const result = importLocalCapabilities(
    ctx.capabilityRegistry,
    input ? { ...input, pool: targetPool } : { pool: targetPool },
    probePaths,
  );
  if (input?.partnerId?.trim() && result.importedSkills.length > 0) {
    let partnerId = canonicalizeId(input.partnerId);
    for (const skill of result.importedSkills) {
      partnerId = bindSkillToPartnerManifestSync(ctx, partnerId, skill.id, targetPool);
    }
    void ctx.registry.syncPartner?.(partnerId).then(() => ctx.registry.reloadPartners?.()).catch(() => {});
  }
  return result;
}
