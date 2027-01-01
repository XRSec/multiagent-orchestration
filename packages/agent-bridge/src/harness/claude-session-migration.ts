/**
 * Purpose: Migrate legacy host ~/.claude session transcripts into an isolated CLAUDE_CONFIG_DIR before resume/fork.
 * Context: Ensures existing MBot Claude Code conversations remain resumable when switching to isolated config directories.
 * Exports/Usage: Export migrateLegacyClaudeSessionIfNeeded({ claudeConfigDir, cwd, sessionId, hostClaudeDir }).
 * Prerequisites: Node >= 22.18.0 (node:fs, node:os, node:path), erasableSyntaxOnly TS.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface MigrateLegacyClaudeSessionInput {
  readonly claudeConfigDir: string;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly hostClaudeDir?: string;
  readonly forkSession?: boolean;
  readonly preferTargetCwdDir?: boolean;
}

export interface MigrateLegacyClaudeSessionResult {
  readonly migrated: boolean;
  readonly targetPath?: string;
}

function sanitizeSessionId(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return undefined;
  }
  return trimmed;
}

function buildEncodedProjectCandidates(cwd: string): string[] {
  const trimmed = cwd.trim();
  if (!trimmed) return [];
  const rawEncoded = trimmed.replace(/[^a-zA-Z0-9]/g, '-');
  const resolvedEncoded = path.resolve(trimmed).replace(/[^a-zA-Z0-9]/g, '-');
  const candidates: string[] = [];
  if (rawEncoded) candidates.push(rawEncoded);
  if (resolvedEncoded && resolvedEncoded !== rawEncoded) {
    candidates.push(resolvedEncoded);
  }
  return candidates;
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function findExactCandidateProjectDir(
  projectsDir: string,
  candidateDirs: readonly string[],
  fileName: string,
): string | undefined {
  for (const dirName of candidateDirs) {
    if (isNonEmptyFile(path.join(projectsDir, dirName, fileName))) {
      return dirName;
    }
  }
  return undefined;
}

function findAnySiblingProjectDir(projectsDir: string, fileName: string): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if ((entry.isDirectory() || entry.isSymbolicLink()) && isNonEmptyFile(path.join(projectsDir, entry.name, fileName))) {
      return entry.name;
    }
  }
  return undefined;
}

function copySubagentDirNonFatal(sourceDir: string, targetDir: string): void {
  try {
    if (!fs.statSync(sourceDir).isDirectory()) return;
    fs.cpSync(sourceDir, targetDir, { recursive: true });
  } catch {
    /* Subagent transcript directory copy is best-effort and non-fatal. */
  }
}

function copyTranscriptIntoTargetDir(
  sourceDir: string,
  targetDir: string,
  fileName: string,
  sessionId: string,
): MigrateLegacyClaudeSessionResult {
  const sourcePath = path.join(sourceDir, fileName);
  const targetPath = path.join(targetDir, fileName);
  if (path.resolve(sourcePath) === path.resolve(targetPath)) {
    return { migrated: false };
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(sourcePath, targetPath);
  } catch {
    return { migrated: false };
  }
  copySubagentDirNonFatal(path.join(sourceDir, sessionId), path.join(targetDir, sessionId));
  return { migrated: true, targetPath };
}

export function migrateLegacyClaudeSessionIfNeeded(
  input: MigrateLegacyClaudeSessionInput,
): MigrateLegacyClaudeSessionResult {
  const sessionId = sanitizeSessionId(input.sessionId);
  const claudeConfigDir = input.claudeConfigDir.trim();
  const hostClaudeDir = input.hostClaudeDir?.trim() || path.join(os.homedir(), '.claude');
  if (!sessionId || !claudeConfigDir) return { migrated: false };

  const fileName = `${sessionId}.jsonl`;
  const candidateDirs = buildEncodedProjectCandidates(input.cwd);
  const targetProjectsDir = path.join(claudeConfigDir, 'projects');
  if (findExactCandidateProjectDir(targetProjectsDir, candidateDirs, fileName)) {
    return { migrated: false };
  }

  const targetEncodedDir = candidateDirs[0];
  const siblingInConfigDir = targetEncodedDir ? findAnySiblingProjectDir(targetProjectsDir, fileName) : undefined;
  if (siblingInConfigDir && targetEncodedDir) {
    return copyTranscriptIntoTargetDir(
      path.join(targetProjectsDir, siblingInConfigDir),
      path.join(targetProjectsDir, targetEncodedDir),
      fileName,
      sessionId,
    );
  }

  if (path.resolve(claudeConfigDir) === path.resolve(hostClaudeDir)) {
    return { migrated: false };
  }

  const sourceProjectsDir = path.join(hostClaudeDir, 'projects');
  const exactHostDir = findExactCandidateProjectDir(sourceProjectsDir, candidateDirs, fileName);
  const matchedDirName = exactHostDir ?? findAnySiblingProjectDir(sourceProjectsDir, fileName);
  if (!matchedDirName) return { migrated: false };

  const destDirName =
    !exactHostDir && (input.forkSession || input.preferTargetCwdDir) && targetEncodedDir
      ? targetEncodedDir
      : matchedDirName;
  return copyTranscriptIntoTargetDir(
    path.join(sourceProjectsDir, matchedDirName),
    path.join(targetProjectsDir, destDirName),
    fileName,
    sessionId,
  );
}
