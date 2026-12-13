/**
 * Purpose: Safe Git repository URL validation, project name derivation, exclusive directory allocation, and bounded git clone.
 * Context: Powers Source B (Git repository import) in ProjectService while blocking ext:: remote helpers, file://, local paths, and traversal.
 * Exports/Usage: Export parseAndValidateGitRepositoryUrl, sanitizeProjectFolderName, allocateExclusiveDirectory, cloneGitRepository, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), git CLI, node:child_process, node:fs, node:path.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type GitRepoUrlProtocol = 'https' | 'ssh' | 'scp';

export interface ParsedGitRepositoryUrl {
  readonly normalizedUrl: string;
  readonly protocol: GitRepoUrlProtocol;
  readonly defaultProjectName: string;
}

export type GitCloneRunner = (args: {
  readonly repositoryUrl: string;
  readonly destinationDir: string;
  readonly timeoutMs: number;
}) => Promise<void>;

export interface CloneGitRepositoryInput {
  readonly repositoryUrl: string;
  readonly destinationDir: string;
  readonly timeoutMs?: number;
  readonly cloneRunner?: GitCloneRunner;
}

const DEFAULT_CLONE_TIMEOUT_MS = 120_000;
const GIT_CLONE_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_ALLOCATE_ATTEMPTS = 500;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCP_URL_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([^\s]+)$/;

function repoError(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

export function sanitizeProjectFolderName(rawName: string, fallback = 'project'): string {
  const withoutGit = rawName.trim().replace(/\.git$/i, '');
  const replaced = withoutGit
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (!replaced || replaced === '.' || replaced === '..') return fallback;
  return replaced.slice(0, 120);
}

function validateRepoPathSegments(rawPath: string): string[] {
  const segments = rawPath.split('/').filter((seg) => seg.length > 0);
  if (segments.length === 0) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git repository URL must include a repository path.');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes('..')) {
      throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git repository URL must not contain relative traversal segments.');
    }
  }
  const last = segments[segments.length - 1].replace(/\.git$/i, '');
  if (!last) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git repository URL has an empty repository slug.');
  }
  return segments;
}

function parseScpRepositoryUrl(trimmed: string): ParsedGitRepositoryUrl {
  const match = SCP_URL_RE.exec(trimmed);
  if (!match) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Unsupported Git repository URL format.');
  }
  const [, user, host, repoPath] = match;
  if (user.startsWith('-') || host.length <= 1 || host.startsWith('-') || host.includes('..')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git repository URL host or user is invalid.');
  }
  if (repoPath.includes('\\') || repoPath.startsWith('/') || repoPath.startsWith('~') || repoPath.startsWith('-')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git repository SCP path must be a relative owner/repo slug.');
  }
  const segments = validateRepoPathSegments(repoPath);
  const defaultProjectName = sanitizeProjectFolderName(segments[segments.length - 1]);
  return { normalizedUrl: trimmed, protocol: 'scp', defaultProjectName };
}

function parseStandardRepositoryUrl(trimmed: string): ParsedGitRepositoryUrl {
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Malformed Git repository URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Only https://, ssh://, and git@host:owner/repo URLs are allowed.');
  }
  if (!parsed.hostname || parsed.hostname.startsWith('-') || parsed.hostname.includes('..')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git repository URL hostname is invalid.');
  }
  if (parsed.search || parsed.hash) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git repository URL must not include query strings or fragments.');
  }
  const segments = validateRepoPathSegments(parsed.pathname);
  const defaultProjectName = sanitizeProjectFolderName(segments[segments.length - 1]);
  return {
    normalizedUrl: trimmed,
    protocol: parsed.protocol === 'https:' ? 'https' : 'ssh',
    defaultProjectName,
  };
}

export function parseAndValidateGitRepositoryUrl(rawUrl: string): ParsedGitRepositoryUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Repository URL is required.');
  }
  if (/\s/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Repository URL must not contain whitespace or control characters.');
  }
  if (trimmed.startsWith('-')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Repository URL must not start with "-".');
  }
  if (trimmed.includes('..')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Repository URL must not contain "..".');
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('ext::') || lower.includes('fd::') || lower.startsWith('file:')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Local file URLs and git remote helper prefixes are forbidden.');
  }
  if (trimmed.includes('::')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Git remote helper syntax "::" is forbidden.');
  }
  if (lower.startsWith('https://') || lower.startsWith('ssh://')) {
    return parseStandardRepositoryUrl(trimmed);
  }
  if (trimmed.includes('://')) {
    throw repoError(400, 'INVALID_REPOSITORY_URL', 'Only https://, ssh://, and git@host:owner/repo URLs are allowed.');
  }
  return parseScpRepositoryUrl(trimmed);
}

export async function allocateExclusiveDirectory(
  parentDir: string,
  baseName: string,
  takenNames?: ReadonlySet<string>,
): Promise<{ readonly path: string; readonly folderName: string }> {
  const resolvedParent = path.resolve(parentDir);
  await fs.promises.mkdir(resolvedParent, { recursive: true });
  const sanitizedBase = sanitizeProjectFolderName(baseName, 'project');
  const loweredTaken = new Set(Array.from(takenNames ?? [], (name) => name.trim().toLowerCase()));

  for (let suffix = 1; suffix <= MAX_ALLOCATE_ATTEMPTS; suffix += 1) {
    const folderName = suffix === 1 ? sanitizedBase : `${sanitizedBase}-${suffix}`;
    if (loweredTaken.has(folderName.toLowerCase())) continue;
    const candidatePath = path.join(resolvedParent, folderName);
    try {
      await fs.promises.mkdir(candidatePath, { recursive: false });
      return { path: fs.realpathSync(candidatePath), folderName };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') continue;
      throw err;
    }
  }
  throw repoError(409, 'DIRECTORY_ALLOCATION_EXHAUSTED', `Could not allocate exclusive folder for ${sanitizedBase}.`);
}

function defaultGitCloneRunner(args: {
  readonly repositoryUrl: string;
  readonly destinationDir: string;
  readonly timeoutMs: number;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['clone', '--no-recurse-submodules', '--', args.repositoryUrl, args.destinationDir],
      {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        timeout: args.timeoutMs,
        maxBuffer: GIT_CLONE_MAX_BUFFER,
      },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const detail = (stderr ?? '').trim() || err.message;
        reject(repoError(502, 'GIT_CLONE_FAILED', `git clone failed: ${detail}`));
      },
    );
  });
}

export async function cloneGitRepository(input: CloneGitRepositoryInput): Promise<ParsedGitRepositoryUrl> {
  const parsed = parseAndValidateGitRepositoryUrl(input.repositoryUrl);
  const timeoutMs = input.timeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS;
  const runner = input.cloneRunner ?? defaultGitCloneRunner;
  await runner({
    repositoryUrl: parsed.normalizedUrl,
    destinationDir: input.destinationDir,
    timeoutMs,
  });
  return parsed;
}
