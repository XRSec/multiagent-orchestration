/**
 * Purpose: Facade delegation helpers for multi-source discovered skills listing and read-only import.
 * Context: Keeps MbotDaemonService (orchestrator/index.ts) within the 500-line limit while resolving partnerDir and cwd.
 * Exports/Usage: Export listDiscoveredSkillEntries and importDiscoveredSkillEntry from './capability-facade-helper.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./gemini-skill-discovery.ts, and ./registry-service.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverMergedSkills,
  safeRealpath,
  type DiscoveredSkillSummary,
} from './gemini-skill-discovery.ts';
import { assertSafeCapabilityId, type CapabilityRegistryService } from './registry-service.ts';
import type { SelfOwnedSkillSummary } from './types.ts';

export interface CapabilityDiscoveryContext {
  readonly stateDir: string;
  readonly capabilityRegistry: CapabilityRegistryService;
  readonly registry: {
    readonly partnersRootDir: string;
    readonly statePartnersDir: string;
    readonly workspaceRoot: string;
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
}

const SAFE_PARTNER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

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

export async function listDiscoveredSkillEntries(
  ctx: CapabilityDiscoveryContext,
  query?: ListDiscoveredSkillsQuery,
): Promise<DiscoveredSkillSummary[]> {
  const cwd = resolveEffectiveCwd(ctx.registry.workspaceRoot, query?.cwd);
  const partnerDir = resolvePartnerDir(ctx, query?.partnerId);
  return discoverMergedSkills({
    cwd,
    stateDir: ctx.stateDir,
    ...(partnerDir ? { partnerDir } : {}),
  });
}

export async function importDiscoveredSkillEntry(
  ctx: CapabilityDiscoveryContext,
  input: ImportDiscoveredSkillParams,
): Promise<SelfOwnedSkillSummary> {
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
  const targetRealDir = safeRealpath(path.join(ctx.capabilityRegistry.skillsDir, safeId));
  if (matched.source === 'mbot' || (targetRealDir && targetRealDir === requestedRealDir)) {
    const existing = ctx.capabilityRegistry.listSkills().find((s) => s.id === safeId);
    if (existing) return existing;
  }
  return ctx.capabilityRegistry.importSkillDir(safeId, matched.sourceDir, { source: matched.source });
}
