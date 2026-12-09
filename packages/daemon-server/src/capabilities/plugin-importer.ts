/**
 * Purpose: One-click plugin importer copying plugin MCP servers & skills into MBot's .mbot/ pool with partner grants.
 * Context: Re-discovers local plugins from trusted roots, enforces safe capability IDs, writes provenance metadata, and reloads partners.
 * Exports/Usage: Export importDiscoveredPlugin and PluginImportContext from './plugin-importer.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ./plugin-discovery.ts, and ./registry-service.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadPartnerSourceBundle } from '@multiagent/agent-bridge';
import { PartnerIdSchema, PartnerManifestSchema } from '@multiagent/agent-bridge/contracts';
import {
  discoverPluginsWithSpecs,
  type DiscoveredPluginDetailed,
  type DiscoveredPluginSource,
  type ImportPluginInput,
  type ImportPluginResult,
  type PluginDiscoveryRoots,
} from './plugin-discovery.ts';
import { assertSafeCapabilityId, type CapabilityRegistryService } from './registry-service.ts';
import type { CapabilitySourceId } from './types.ts';

export interface PluginImportRegistry {
  resolvePartnerDir(partnerId: string): string | undefined;
  ensureDefaultPartnerSeeded(): Promise<void>;
  invalidateAllCompiled(): void;
  syncPartner(partnerId: string): Promise<unknown>;
  reloadPartners(): Promise<unknown>;
}

export interface PluginImportContext {
  readonly capabilityRegistry: CapabilityRegistryService;
  readonly registry: PluginImportRegistry;
  invalidatePartnerCache(partnerId: string, closeLiveSessions?: boolean): Promise<void>;
  invalidateIdleDependents(partnerId: string): Promise<void>;
}

function mapPluginSourceToCapabilitySource(source: DiscoveredPluginSource): CapabilitySourceId {
  if (source === 'antigravity') return 'antigravity';
  if (source === 'claude-code') return 'claude';
  return 'agents';
}

function canonicalizeGrantPartnerId(raw: string): string {
  const trimmed = raw.trim();
  const normalized = trimmed === 'default-agy' || trimmed === 'default-claude' ? 'default' : trimmed;
  const parsed = PartnerIdSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new Error(`Invalid partnerId "${raw}".`);
  }
  return parsed.data;
}

function validateImportInput(input: ImportPluginInput): {
  pluginId: string;
  skillFilter?: Set<string>;
  mcpFilter?: Set<string>;
  partnerIds: string[];
} {
  const pluginId = assertSafeCapabilityId(input.pluginId);
  const skillFilter = input.skillIds ? new Set(input.skillIds.map((id) => assertSafeCapabilityId(id))) : undefined;
  const mcpFilter = input.mcpServerNames
    ? new Set(input.mcpServerNames.map((name) => assertSafeCapabilityId(name)))
    : undefined;
  const partnerIds = [...new Set((input.grantToPartnerIds ?? []).map(canonicalizeGrantPartnerId))];
  return { pluginId, skillFilter, mcpFilter, partnerIds };
}

function importSelectedMcpServers(
  registry: CapabilityRegistryService,
  plugin: DiscoveredPluginDetailed,
  input: ImportPluginInput,
  mcpFilter?: ReadonlySet<string>,
): { imported: string[]; skipped: string[]; allOwnedSelected: string[] } {
  if (input.includeMcp === false) return { imported: [], skipped: [], allOwnedSelected: [] };
  const selected = mcpFilter
    ? plugin.mcpSpecs.filter((item) => mcpFilter.has(item.summary.name))
    : plugin.mcpSpecs;
  const owned = registry.getMcpConfig().servers;
  const source = mapPluginSourceToCapabilitySource(plugin.summary.source);
  const imported: string[] = [];
  const skipped: string[] = [];
  const allOwnedSelected: string[] = [];

  for (const item of selected) {
    const name = assertSafeCapabilityId(item.summary.name);
    if (name in owned && !input.overwrite) {
      skipped.push(name);
      allOwnedSelected.push(name);
      continue;
    }
    registry.upsertMcpServer(name, item.spec, {
      source,
      description: `Imported from ${plugin.summary.source} plugin ${plugin.summary.name}`,
    });
    imported.push(name);
    allOwnedSelected.push(name);
  }
  return { imported, skipped, allOwnedSelected };
}

function importSelectedSkills(
  registry: CapabilityRegistryService,
  plugin: DiscoveredPluginDetailed,
  input: ImportPluginInput,
  skillFilter?: ReadonlySet<string>,
): { imported: string[]; skipped: string[]; allOwnedSelected: string[] } {
  if (input.includeSkills === false) return { imported: [], skipped: [], allOwnedSelected: [] };
  const selected = skillFilter
    ? plugin.summary.skills.filter((s) => skillFilter.has(s.id))
    : plugin.summary.skills;
  const imported: string[] = [];
  const skipped: string[] = [];
  const allOwnedSelected: string[] = [];

  for (const skill of selected) {
    const safeSkillId = assertSafeCapabilityId(skill.id);
    const exists = Boolean(registry.getSkill(safeSkillId));
    if (exists && !input.overwrite) {
      skipped.push(safeSkillId);
      allOwnedSelected.push(safeSkillId);
      continue;
    }
    registry.importSkillDir(safeSkillId, skill.sourceDir, {
      source: `plugin:${plugin.summary.source}:${plugin.summary.id}`,
    });
    imported.push(safeSkillId);
    allOwnedSelected.push(safeSkillId);
  }
  return { imported, skipped, allOwnedSelected };
}

function mergeSkillAllowlist(existing: readonly string[], additions: readonly string[]): string[] {
  const seenStripped = new Set(
    existing.map((entry) => (entry.startsWith('shared:') ? entry.slice('shared:'.length) : entry)),
  );
  const next = [...existing];
  for (const skillId of additions) {
    if (!seenStripped.has(skillId)) {
      seenStripped.add(skillId);
      next.push(skillId);
    }
  }
  return next;
}

function mergeUniqueStrings(existing: readonly string[], additions: readonly string[]): string[] {
  const seen = new Set(existing);
  const next = [...existing];
  for (const item of additions) {
    if (!seen.has(item)) {
      seen.add(item);
      next.push(item);
    }
  }
  return next;
}

async function resolveWritablePartnerDir(
  ctx: PluginImportContext,
  partnerId: string,
): Promise<string | undefined> {
  let partnerDir = ctx.registry.resolvePartnerDir(partnerId);
  if (!partnerDir && partnerId === 'default') {
    await ctx.registry.ensureDefaultPartnerSeeded();
    partnerDir = ctx.registry.resolvePartnerDir(partnerId);
  }
  return partnerDir;
}

function enableGrantedSkillPolicies(
  existingGrants: Record<string, { enabled: boolean; pinned?: boolean }> | undefined,
  skillIds: readonly string[],
): Record<string, { enabled: boolean; pinned?: boolean }> | undefined {
  if (!existingGrants) return undefined;
  const nextGrants = { ...existingGrants };
  for (const skillId of skillIds) {
    const entry = nextGrants[skillId];
    if (entry && !entry.enabled) {
      nextGrants[skillId] = { ...entry, enabled: true };
    }
  }
  return nextGrants;
}

async function writeValidatedPartnerManifest(
  partnerDir: string,
  nextManifest: ReturnType<typeof PartnerManifestSchema.parse>,
): Promise<void> {
  const manifestPath = path.join(partnerDir, 'manifest.json');
  const backup = fs.readFileSync(manifestPath, 'utf8');
  fs.writeFileSync(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8');
  try {
    await loadPartnerSourceBundle(partnerDir);
  } catch (error) {
    fs.writeFileSync(manifestPath, backup, 'utf8');
    throw error;
  }
}

async function grantCapabilitiesToPartner(
  ctx: PluginImportContext,
  partnerId: string,
  skillIds: readonly string[],
  mcpServerNames: readonly string[],
): Promise<boolean> {
  const partnerDir = await resolveWritablePartnerDir(ctx, partnerId);
  if (!partnerDir) return false;

  const rawManifest = JSON.parse(fs.readFileSync(path.join(partnerDir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
  const current = PartnerManifestSchema.parse(rawManifest);
  const nextSkillGrants = enableGrantedSkillPolicies(current.skillGrants, skillIds);
  const nextManifest = PartnerManifestSchema.parse({
    ...rawManifest,
    skills: mergeSkillAllowlist(current.skills, skillIds),
    mcpServers: mergeUniqueStrings(current.mcpServers, mcpServerNames),
    ...(nextSkillGrants ? { skillGrants: nextSkillGrants } : {}),
  });

  await writeValidatedPartnerManifest(partnerDir, nextManifest);
  await ctx.invalidatePartnerCache(partnerId, false);
  await ctx.invalidateIdleDependents(partnerId);
  await ctx.registry.syncPartner(partnerId);
  await ctx.registry.reloadPartners();
  await ctx.registry.syncPartner(partnerId);
  return true;
}

export async function importDiscoveredPlugin(
  ctx: PluginImportContext,
  input: ImportPluginInput,
  roots?: PluginDiscoveryRoots,
): Promise<ImportPluginResult> {
  const { pluginId, skillFilter, mcpFilter, partnerIds } = validateImportInput(input);
  const discovered = discoverPluginsWithSpecs(ctx.capabilityRegistry, roots);
  const plugin = discovered.find(
    (item) => item.summary.id === pluginId && item.summary.source === input.source,
  );
  if (!plugin) {
    throw new Error(`Plugin not found: ${input.source}:${pluginId}`);
  }

  const mcpOutcome = importSelectedMcpServers(ctx.capabilityRegistry, plugin, input, mcpFilter);
  const skillOutcome = importSelectedSkills(ctx.capabilityRegistry, plugin, input, skillFilter);

  if (mcpOutcome.imported.length > 0 || skillOutcome.imported.length > 0) {
    ctx.registry.invalidateAllCompiled();
  }

  const grantedPartnerIds: string[] = [];
  for (const partnerId of partnerIds) {
    const granted = await grantCapabilitiesToPartner(
      ctx,
      partnerId,
      skillOutcome.allOwnedSelected,
      mcpOutcome.allOwnedSelected,
    );
    if (granted) grantedPartnerIds.push(partnerId);
  }

  return {
    pluginId: plugin.summary.id,
    source: plugin.summary.source,
    importedSkills: skillOutcome.imported,
    importedMcpServers: mcpOutcome.imported,
    skippedSkills: skillOutcome.skipped,
    skippedMcpServers: mcpOutcome.skipped,
    grantedPartnerIds,
  };
}
