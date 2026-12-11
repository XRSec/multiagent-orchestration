/**
 * Purpose: MBot Partner-backed subagent manifest/SOUL resolver and conversation extraDirs artifact merger for ManagedHarnessManager.
 * Context: Bridges <stateDir>/partners, <workspaceRoot>/partners, and bundled-partners into managed child spawns before .claude/agents fallback.
 * Exports/Usage: Export resolveManagedPartnerDefinition, applyPartnerDefaultsToSpawnInput, mergeConversationExtraDirsIntoArtifact, ResolvedManagedPartnerDefinition.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:path, node:url, @multiagent/agent-bridge, ../contracts.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact, EffortLevel, HarnessId, SessionPermissionMode } from '@multiagent/agent-bridge/contracts';
import type { SpawnManagedHarnessInput } from '../contracts.ts';

const DEFAULT_BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../../bundled-partners', import.meta.url));
const VALID_EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'max']);
const VALID_PERMISSIONS = new Set<SessionPermissionMode>(['default', 'accept-edits', 'auto', 'bypass']);

export interface ResolvedManagedPartnerDefinition {
  readonly partnerId: string;
  readonly partnerDir: string;
  readonly description?: string;
  readonly systemPrompt: string;
  readonly nativeTools: readonly string[];
  readonly defaultHarness?: HarnessId;
  readonly defaultModel?: string;
  readonly harnessModels?: Partial<Record<HarnessId, string>>;
  readonly defaultEffort?: EffortLevel;
  readonly defaultPermissionMode?: SessionPermissionMode;
}
export interface ResolveManagedPartnerInput { readonly agentName?: string | null; readonly stateDir?: string; readonly workspaceRoot: string; readonly bundledPartnersDir?: string; }

const asHarnessId = (v: unknown): HarnessId | undefined => (v === 'agy' || v === 'claude-code' ? v : undefined);
const asNonEmptyString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);

function parseHarnessModels(raw: unknown): Partial<Record<HarnessId, string>> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const agy = asNonEmptyString(obj.agy);
  const claude = asNonEmptyString(obj['claude-code']);
  if (!agy && !claude) return undefined;
  return { ...(agy ? { agy } : {}), ...(claude ? { 'claude-code': claude } : {}) };
}

function parseStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim());
}

function parseOptionalPartnerFields(manifest: Record<string, unknown>) {
  const description = asNonEmptyString(manifest.description);
  const defaultHarness = asHarnessId(manifest.defaultHarness);
  const defaultModel = asNonEmptyString(manifest.defaultModel);
  const harnessModels = parseHarnessModels(manifest.harnessModels);
  const effortRaw = asNonEmptyString(manifest.defaultEffort) as EffortLevel | undefined;
  const permRaw = asNonEmptyString(manifest.defaultPermissionMode) as SessionPermissionMode | undefined;
  return {
    ...(description ? { description } : {}),
    ...(defaultHarness ? { defaultHarness } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(harnessModels ? { harnessModels } : {}),
    ...(effortRaw && VALID_EFFORTS.has(effortRaw) ? { defaultEffort: effortRaw } : {}),
    ...(permRaw && VALID_PERMISSIONS.has(permRaw) ? { defaultPermissionMode: permRaw } : {}),
  };
}

function readPartnerDirDefinition(partnerDir: string, fallbackId: string): ResolvedManagedPartnerDefinition | null {
  const manifestPath = path.join(partnerDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const soulPath = path.join(partnerDir, 'SOUL.md');
    const systemPrompt = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf8').trim() : '';
    return {
      partnerId: asNonEmptyString(manifest.id) ?? fallbackId,
      partnerDir,
      systemPrompt,
      nativeTools: parseStringList(manifest.nativeTools),
      ...parseOptionalPartnerFields(manifest),
    };
  } catch {
    return null;
  }
}

export function resolveManagedPartnerDefinition(input: ResolveManagedPartnerInput): ResolvedManagedPartnerDefinition | null {
  const safeName = input.agentName?.trim().replace(/[^a-zA-Z0-9_.-]/g, '') ?? '';
  if (!safeName) return null;
  const rawRoots = [
    ...(input.stateDir ? [path.join(input.stateDir, 'partners')] : []),
    path.join(input.workspaceRoot, 'partners'),
    path.join(input.bundledPartnersDir ?? DEFAULT_BUNDLED_PARTNERS_DIR),
  ];
  const seen = new Set<string>();
  for (const root of rawRoots) {
    const candidateDir = path.resolve(root, safeName);
    if (seen.has(candidateDir)) continue;
    seen.add(candidateDir);
    const loaded = readPartnerDirDefinition(candidateDir, safeName);
    if (loaded) return loaded;
  }
  return null;
}

function resolveInheritedModel(
  partnerDef: ResolvedManagedPartnerDefinition,
  effectiveHarness: HarnessId,
): string | undefined {
  const harnessModel = partnerDef.harnessModels?.[effectiveHarness]?.trim();
  if (harnessModel) return harnessModel;
  const fallbackModel = partnerDef.defaultModel?.trim();
  if (!fallbackModel) return undefined;
  if (partnerDef.defaultHarness === effectiveHarness || isModelValidForHarness(fallbackModel, effectiveHarness)) {
    return fallbackModel;
  }
  return undefined;
}

function hasExplicitModelOrRoute(input: SpawnManagedHarnessInput): boolean {
  return Boolean(input.model?.trim() || input.routeId?.trim() || input.providerId?.trim());
}

function pickSpawnHarness(input: SpawnManagedHarnessInput, partnerDef: ResolvedManagedPartnerDefinition): HarnessId | undefined {
  if (input.harness) return input.harness;
  return hasExplicitModelOrRoute(input) ? undefined : partnerDef.defaultHarness;
}

function pickSpawnModel(
  input: SpawnManagedHarnessInput,
  partnerDef: ResolvedManagedPartnerDefinition,
  effectiveHarness: HarnessId,
): string | null | undefined {
  if (input.model?.trim() || input.routeId?.trim()) return input.model;
  return resolveInheritedModel(partnerDef, effectiveHarness) ?? input.model;
}

function buildMergedSpawnOverrides(
  harness: HarnessId | undefined, model: string | null | undefined,
  effort: EffortLevel | undefined, permissionMode: SessionPermissionMode | undefined,
): Partial<SpawnManagedHarnessInput> {
  const out: Record<string, unknown> = {};
  if (harness) out.harness = harness;
  if (model !== undefined) out.model = model;
  if (effort) out.effort = effort;
  if (permissionMode) out.permissionMode = permissionMode;
  return out as Partial<SpawnManagedHarnessInput>;
}

export function applyPartnerDefaultsToSpawnInput(input: SpawnManagedHarnessInput, partnerDef: ResolvedManagedPartnerDefinition | null): SpawnManagedHarnessInput {
  if (!partnerDef) return input;
  const harness = pickSpawnHarness(input, partnerDef);
  const effectiveHarness = harness ?? partnerDef.defaultHarness ?? 'claude-code';
  const model = pickSpawnModel(input, partnerDef, effectiveHarness);
  return { ...input, ...buildMergedSpawnOverrides(harness, model, input.effort ?? partnerDef.defaultEffort, input.permissionMode ?? partnerDef.defaultPermissionMode) };
}

export function mergeConversationExtraDirsIntoArtifact(
  artifact: CompiledPartnerArtifact,
  extraDirs?: readonly string[],
): CompiledPartnerArtifact {
  if (!extraDirs || extraDirs.length === 0) return artifact;
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const rawDir of [...(artifact.addDirs ?? []), ...extraDirs]) {
    const trimmed = rawDir.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    merged.push(resolved);
  }
  return merged.length > 0 ? { ...artifact, addDirs: merged } : artifact;
}
