/**
 * Purpose: Isolated per-partner AGY runtime projection and stale directory pruning.
 * Context: Projects each partner into <runtimeAgyDir>/partners/<partnerId>/.agents/{agents,skills} to prevent skill collisions.
 * Exports/Usage: Export resolvePartnerRuntimeAgyDir, writeRuntimeAgyProjection, and pruneStaleRuntimeAgyAgents.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ./skill-projection-helper.ts.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { materializeSkillsToDir, type MaterializeSkillEntry } from './skill-projection-helper.ts';

export function resolvePartnerRuntimeAgyDir(runtimeAgyDir: string, partnerId: string): string {
  const trimmedId = partnerId.trim();
  if (!trimmedId || trimmedId.includes('/') || trimmedId.includes('\\') || trimmedId.includes('..')) {
    throw new Error(`Invalid partnerId "${partnerId}" for runtime AGY projection.`);
  }
  return path.join(path.resolve(runtimeAgyDir), 'partners', trimmedId);
}

export async function writeRuntimeAgyProjection(
  runtimeAgyDir: string | undefined,
  partnerId: string,
  compiledMarkdown: string,
  resolvedEntries: readonly MaterializeSkillEntry[],
): Promise<string[] | undefined> {
  const trimmed = runtimeAgyDir?.trim();
  if (!trimmed) {
    return undefined;
  }
  const partnerRuntimeDir = resolvePartnerRuntimeAgyDir(trimmed, partnerId);
  const agentPath = path.join(partnerRuntimeDir, '.agents', 'agents', `${partnerId}.md`);
  await fs.mkdir(path.dirname(agentPath), { recursive: true });
  await fs.writeFile(agentPath, compiledMarkdown, 'utf8');

  const skillsDir = path.join(partnerRuntimeDir, '.agents', 'skills');
  fsSync.rmSync(skillsDir, { recursive: true, force: true });
  if (resolvedEntries.length > 0) {
    await materializeSkillsToDir(skillsDir, resolvedEntries);
  }
  return [partnerRuntimeDir];
}

async function pruneStalePartnerRuntimeDirs(
  resolvedDir: string,
  activeSet: ReadonlySet<string>,
  prunedSet: Set<string>,
): Promise<void> {
  const partnersDir = path.join(resolvedDir, 'partners');
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(partnersDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (activeSet.has(entry.name)) continue;
    fsSync.rmSync(path.join(partnersDir, entry.name), { recursive: true, force: true });
    prunedSet.add(entry.name);
  }
}

async function pruneLegacySharedAgentFiles(
  resolvedDir: string,
  activeSet: ReadonlySet<string>,
  prunedSet: Set<string>,
): Promise<void> {
  const agentsDir = path.join(resolvedDir, '.agents', 'agents');
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(agentsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const stem = entry.name.slice(0, -3);
    if (activeSet.has(stem)) continue;
    fsSync.rmSync(path.join(agentsDir, entry.name), { force: true });
    prunedSet.add(stem);
  }
}

export async function pruneStaleRuntimeAgyAgents(
  runtimeAgyDir: string | undefined,
  activePartnerIds: Iterable<string>,
): Promise<string[]> {
  const trimmed = runtimeAgyDir?.trim();
  if (!trimmed) return [];
  const resolvedDir = path.resolve(trimmed);
  const activeSet = new Set(Array.from(activePartnerIds, (id) => id.trim()).filter(Boolean));
  const prunedSet = new Set<string>();
  await pruneStalePartnerRuntimeDirs(resolvedDir, activeSet, prunedSet);
  await pruneLegacySharedAgentFiles(resolvedDir, activeSet, prunedSet);
  return [...prunedSet].sort();
}
