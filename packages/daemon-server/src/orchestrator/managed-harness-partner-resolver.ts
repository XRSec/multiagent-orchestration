/**
 * Purpose: MBot Partner-backed subagent manifest/SOUL resolver and conversation extraDirs artifact merger for ManagedHarnessManager.
 * Context: Bridges <stateDir>/partners, <workspaceRoot>/partners, and bundled-partners into managed child spawns before .claude/agents fallback.
 * Exports/Usage: Export resolveManagedPartnerDefinition, applyPartnerDefaultsToSpawnInput, mergeConversationExtraDirsIntoArtifact, ResolvedManagedPartnerDefinition.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:path, node:url, @multiagent/agent-bridge, ../contracts.ts.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EFFORT_LEVELS, type CompiledPartnerArtifact, type EffortLevel, type HarnessId, type SessionPermissionMode } from '@multiagent/agent-bridge/contracts';
import type { SpawnManagedHarnessInput } from '../contracts.ts';

const DEFAULT_BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../../bundled-partners', import.meta.url));
const VALID_EFFORTS = new Set<EffortLevel>(EFFORT_LEVELS);
const VALID_PERMISSIONS = new Set<SessionPermissionMode>(['default', 'accept-edits', 'auto', 'bypass']);
const LEGACY_UNMODIFIED_BUNDLED_MANIFEST_SHA256S = new Set<string>([
  'b36537d9b43bf442ecf25dbb13555092e7150af4ecccaf221bdb6c74d62ac095',
  '5a80ec19292d39c77ce75b380a6cd6a99bda9e069328714e3138b32e2ff0d085',
]);

export type PartnerDefinitionOrigin = 'workspace' | 'state' | 'bundled';

export interface PartnerSearchRootEntry {
  readonly rootDir: string;
  readonly origin: PartnerDefinitionOrigin;
}

export interface ResolvedManagedPartnerDefinition {
  readonly partnerId: string;
  readonly partnerDir: string;
  readonly partnerOrigin?: PartnerDefinitionOrigin;
  readonly description?: string;
  readonly systemPrompt: string;
  readonly nativeTools: readonly string[];
  readonly defaultHarness?: HarnessId;
  readonly defaultModel?: string;
  readonly harnessModels?: Partial<Record<HarnessId, string>>;
  readonly defaultEffort?: EffortLevel;
  readonly defaultPermissionMode?: SessionPermissionMode;
}
export interface ResolveManagedPartnerInput {
  readonly agentName?: string | null;
  readonly stateDir?: string;
  readonly workspaceRoot: string;
  readonly partnersRootDir?: string;
  readonly bundledPartnersDir?: string;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] !== undefined) sorted[key] = canonicalizeJsonValue(obj[key]);
    }
    return sorted;
  }
  return value;
}

export function isLegacyUnmodifiedBundledManifest(manifest: unknown): boolean {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
  const hash = createHash('sha256').update(JSON.stringify(canonicalizeJsonValue(manifest))).digest('hex');
  return LEGACY_UNMODIFIED_BUNDLED_MANIFEST_SHA256S.has(hash);
}

export function normalizeLegacyUnmodifiedPartnerManifest<T extends Record<string, unknown>>(manifest: T): T {
  if (!isLegacyUnmodifiedBundledManifest(manifest)) return manifest;
  const next: Record<string, unknown> = { ...manifest, modelTier: 'inherit' };
  delete next.defaultModel;
  delete next.harnessModels;
  return next as T;
}

export function resolvePartnerSearchRoots(input: {
  readonly workspaceRoot: string;
  readonly partnersRootDir?: string;
  readonly stateDir?: string;
  readonly bundledPartnersDir?: string;
  readonly includeBundled?: boolean;
}): PartnerSearchRootEntry[] {
  const workspacePartners = input.partnersRootDir?.trim()
    ? path.resolve(input.partnersRootDir)
    : path.join(path.resolve(input.workspaceRoot), 'partners');
  const candidates: PartnerSearchRootEntry[] = [{ rootDir: workspacePartners, origin: 'workspace' }];
  if (input.stateDir?.trim()) {
    candidates.push({ rootDir: path.join(path.resolve(input.stateDir), 'partners'), origin: 'state' });
  }
  if (input.includeBundled !== false) {
    candidates.push({
      rootDir: path.resolve(input.bundledPartnersDir ?? DEFAULT_BUNDLED_PARTNERS_DIR),
      origin: 'bundled',
    });
  }
  const seen = new Set<string>();
  const out: PartnerSearchRootEntry[] = [];
  for (const entry of candidates) {
    const resolved = path.resolve(entry.rootDir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push({ rootDir: resolved, origin: entry.origin });
  }
  return out;
}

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

function readPartnerDirDefinition(
  partnerDir: string,
  fallbackId: string,
  origin: PartnerDefinitionOrigin,
): ResolvedManagedPartnerDefinition | null {
  const manifestPath = path.join(partnerDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const manifest = origin === 'workspace' ? rawManifest : normalizeLegacyUnmodifiedPartnerManifest(rawManifest);
    if (manifest.internalOnly === true || manifest.id === 'memory-curator') return null;
    const soulPath = path.join(partnerDir, 'SOUL.md');
    const systemPrompt = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf8').trim() : '';
    return {
      partnerId: asNonEmptyString(manifest.id) ?? fallbackId,
      partnerDir,
      partnerOrigin: origin,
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
  if (safeName === 'memory-curator') throw new Error('[INTERNAL_PARTNER_FORBIDDEN] Reserved system partner.');
  const roots = resolvePartnerSearchRoots({
    workspaceRoot: input.workspaceRoot,
    partnersRootDir: input.partnersRootDir,
    stateDir: input.stateDir,
    bundledPartnersDir: input.bundledPartnersDir,
    includeBundled: true,
  });
  for (const { rootDir, origin } of roots) {
    const candidateDir = path.resolve(rootDir, safeName);
    const loaded = readPartnerDirDefinition(candidateDir, safeName, origin);
    if (loaded) return loaded;
  }
  return null;
}

export function applyPartnerDefaultsToSpawnInput(
  input: SpawnManagedHarnessInput,
  partnerDef: ResolvedManagedPartnerDefinition | null,
  parentPermissionMode?: SessionPermissionMode,
): SpawnManagedHarnessInput {
  const effort = input.effort ?? partnerDef?.defaultEffort;
  const permissionMode = input.permissionMode ?? parentPermissionMode ?? partnerDef?.defaultPermissionMode;
  if (!effort && !permissionMode) return input;
  return {
    ...input,
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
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
