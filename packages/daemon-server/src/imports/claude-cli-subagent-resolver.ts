/**
 * Purpose: Deterministic waterfall resolver for live and completed Claude CLI subagent sessions on disk.
 * Context: Resolves sessionId/--resume -> redirect .json -> correlated ~/.claude/projects/<encoded-cwd>/*.jsonl with --no-session-persistence fallback.
 * Exports/Usage: Export resolveClaudeCliSubagentSession, encodeClaudeProjectDirName, extractResumeSessionId, extractRedirectJsonPath.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./claude-cli-jsonl-live-parser.ts, and ./types.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildRedirectJsonSnapshot,
  parseClaudeCliJsonlLive,
  readClaudeJsonlHeadSummary,
  type ClaudeCliSubagentSessionSnapshot,
  type ClaudeJsonlHeadSummary,
  type RedirectJsonPayload,
} from './claude-cli-jsonl-live-parser.ts';
import { resolveImportSourceRoots } from './types.ts';

export interface ResolveClaudeSubagentInput {
  cwd?: string;
  sessionId?: string;
  command?: string;
  agentType?: string;
  promptSnippet?: string;
  startedAt?: string;
}

export interface ResolveClaudeSubagentOptions {
  claudeProjectsDir?: string;
  stateDir?: string;
  defaultCwd?: string;
  nowMs?: number;
}

interface RedirectJsonCandidate {
  filePath: string;
  mtimeMs: number;
  payload: RedirectJsonPayload;
}

interface CorrelationContext {
  tags: string[];
  snippets: string[];
  agentType?: string;
  startedAtMs?: number;
}

const MAX_SCAN_FILES = 40;
const MIN_SUBSTRING_LEN = 24;

export function encodeClaudeProjectDirName(cwd: string): string {
  const normalized = cwd.trim().replace(/[\\/]+$/, '') || '/';
  return normalized.replace(/[^a-zA-Z0-9-]/g, '-');
}

export function extractResumeSessionId(command?: string): string | undefined {
  if (!command) return undefined;
  const resumeMatch = /--resume(?:\s+|=)['"]?([0-9a-fA-F-]{36})['"]?/.exec(command);
  if (resumeMatch?.[1]) return resumeMatch[1];
  const sessionMatch = /--session-id(?:\s+|=)['"]?([0-9a-fA-F-]{36})['"]?/.exec(command);
  return sessionMatch?.[1];
}

export function extractAgentFromCommand(command?: string): string | undefined {
  if (!command) return undefined;
  const match = /--agent(?:\s+|=)['"]?([A-Za-z0-9_.:-]+)['"]?/.exec(command);
  return match?.[1];
}

export function extractRedirectJsonPath(command?: string, cwd?: string): string | undefined {
  if (!command) return undefined;
  const match = /(?:^|[\s;|&(]|[^0-9>])(?:1)?>(?!>)\s*['"]?([^\s'"|;&)]+\.json)['"]?/.exec(command);
  if (!match?.[1]) return undefined;
  const rawPath = match[1];
  if (path.isAbsolute(rawPath)) return rawPath;
  return cwd ? path.resolve(cwd, rawPath) : path.resolve(rawPath);
}

function isSafeSessionId(sessionId: string): boolean {
  return Boolean(sessionId) && !sessionId.includes('/') && !sessionId.includes('\\') && !sessionId.includes('..');
}

function locateSessionJsonlPath(sessionId: string, claudeProjectsDir: string, cwd?: string): string | undefined {
  if (!isSafeSessionId(sessionId) || !fs.existsSync(claudeProjectsDir)) return undefined;
  const fileName = `${sessionId}.jsonl`;
  if (cwd) {
    const direct = path.join(claudeProjectsDir, encodeClaudeProjectDirName(cwd), fileName);
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  }
  for (const entry of fs.readdirSync(claudeProjectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'subagents' || entry.name === 'tool-results') continue;
    const candidate = path.join(claudeProjectsDir, entry.name, fileName);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function readRedirectJson(filePath: string): RedirectJsonCandidate | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return { filePath, mtimeMs: stat.mtimeMs, payload: parsed as RedirectJsonPayload };
  } catch {
    return undefined;
  }
}

function collectJsonlFilesInDir(dirPath: string, out: Array<{ filePath: string; mtimeMs: number }>): void {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const full = path.join(dirPath, entry.name);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile()) out.push({ filePath: full, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore files deleted concurrently during live scans.
    }
  }
}

function listRecentProjectJsonlFiles(claudeProjectsDir: string, cwd?: string): string[] {
  if (!fs.existsSync(claudeProjectsDir)) return [];
  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  if (cwd) {
    const encodedDir = path.join(claudeProjectsDir, encodeClaudeProjectDirName(cwd));
    if (fs.existsSync(encodedDir)) {
      collectJsonlFilesInDir(encodedDir, candidates);
    }
  }
  if (candidates.length === 0) {
    for (const entry of fs.readdirSync(claudeProjectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'subagents' || entry.name === 'tool-results') continue;
      collectJsonlFilesInDir(path.join(claudeProjectsDir, entry.name), candidates);
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, MAX_SCAN_FILES).map((c) => c.filePath);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function extractCorrelationContext(input: ResolveClaudeSubagentInput, agentType?: string): CorrelationContext {
  const sources = [input.promptSnippet, input.command].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const tagSet = new Set<string>();
  const snippetSet = new Set<string>();
  for (const src of sources) {
    for (const match of src.matchAll(/\[([A-Za-z0-9][A-Za-z0-9_.:-]{1,64})\]/g)) {
      tagSet.add(`[${match[1]}]`);
    }
    collectBriefSnippets(src, snippetSet);
  }
  const parsedStart = input.startedAt ? Date.parse(input.startedAt) : Number.NaN;
  return {
    tags: [...tagSet],
    snippets: [...snippetSet],
    agentType,
    startedAtMs: Number.isNaN(parsedStart) ? undefined : parsedStart,
  };
}

function collectBriefSnippets(src: string, out: Set<string>): void {
  const briefMatches = [...src.matchAll(/<(?:task_brief|repair_brief)>([\s\S]*?)<\/(?:task_brief|repair_brief)>/gi)];
  const targets = briefMatches.length > 0 ? briefMatches.map((m) => m[1]) : [src];
  for (const raw of targets) {
    const norm = normalizeWhitespace(raw);
    if (norm.length >= MIN_SUBSTRING_LEN) {
      out.add(norm.slice(0, 120));
    }
    for (const line of raw.split('\n')) {
      const cleanLine = normalizeWhitespace(line);
      if (cleanLine.length >= MIN_SUBSTRING_LEN) out.add(cleanLine.slice(0, 96));
    }
  }
}

function scoreCandidate(head: ClaudeJsonlHeadSummary, ctx: CorrelationContext): { score: number; diffMs?: number } {
  const normPrompt = head.promptText ? normalizeWhitespace(head.promptText) : '';
  let score = 0;
  let strongMatch = false;
  if (normPrompt) {
    for (const tag of ctx.tags) {
      if (normPrompt.includes(tag)) {
        strongMatch = true;
        break;
      }
    }
    if (!strongMatch) {
      for (const snippet of ctx.snippets) {
        if (normPrompt.includes(snippet)) {
          strongMatch = true;
          break;
        }
      }
    }
  }
  if (strongMatch) score += 100;
  const agentMatch = Boolean(ctx.agentType && head.agentSetting === ctx.agentType);
  if (agentMatch) score += 30;
  let diffMs: number | undefined;
  if (ctx.startedAtMs !== undefined) {
    const fileStartMs = head.firstTimestampMs ?? head.mtimeMs;
    diffMs = Math.abs(fileStartMs - ctx.startedAtMs);
    if (diffMs <= 30_000) score += 25;
    else if (diffMs <= 90_000) score += 15;
    else if (diffMs <= 180_000) score += 5;
  }
  const passes = score >= 45 || (score >= 30 && agentMatch && diffMs !== undefined && diffMs <= 60_000);
  return { score: passes ? score : 0, diffMs };
}

function findCorrelatedSessionFile(
  claudeProjectsDir: string,
  input: ResolveClaudeSubagentInput,
  cwd: string | undefined,
  agentType: string | undefined,
): string | undefined {
  const files = listRecentProjectJsonlFiles(claudeProjectsDir, cwd);
  if (files.length === 0) return undefined;
  const ctx = extractCorrelationContext(input, agentType);
  let best: { filePath: string; score: number; diffMs: number; mtimeMs: number } | undefined;
  for (const filePath of files) {
    const head = readClaudeJsonlHeadSummary(filePath);
    if (!head) continue;
    const { score, diffMs } = scoreCandidate(head, ctx);
    if (score <= 0) continue;
    const candidateDiff = diffMs ?? Number.MAX_SAFE_INTEGER;
    if (
      !best ||
      score > best.score ||
      (score === best.score && candidateDiff < best.diffMs) ||
      (score === best.score && candidateDiff === best.diffMs && head.mtimeMs > best.mtimeMs)
    ) {
      best = { filePath, score, diffMs: candidateDiff, mtimeMs: head.mtimeMs };
    }
  }
  return best?.filePath;
}

function tryResolveExplicitJsonl(
  sessionId: string | undefined,
  claudeProjectsDir: string,
  cwd: string | undefined,
  agentType: string | undefined,
  nowMs?: number,
): ClaudeCliSubagentSessionSnapshot | undefined {
  if (!sessionId) return undefined;
  const filePath = locateSessionJsonlPath(sessionId, claudeProjectsDir, cwd);
  if (!filePath) return undefined;
  return parseClaudeCliJsonlLive(filePath, { agentType, nowMs });
}

function listCandidateClaudeProjectsDirs(options?: ResolveClaudeSubagentOptions): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (dir?: string) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (!seen.has(resolved)) { seen.add(resolved); dirs.push(resolved); }
  };
  if (options?.stateDir?.trim()) {
    add(path.join(path.resolve(options.stateDir), 'engines', 'claude', 'home', 'projects'));
  }
  add(options?.claudeProjectsDir ?? resolveImportSourceRoots().claudeProjectsDir);
  return dirs;
}

export function resolveClaudeCliSubagentSession(
  input: ResolveClaudeSubagentInput,
  options?: ResolveClaudeSubagentOptions,
): ClaudeCliSubagentSessionSnapshot {
  const projectDirs = listCandidateClaudeProjectsDirs(options);
  const effectiveCwd = input.cwd?.trim() || options?.defaultCwd?.trim() || undefined;
  const effectiveAgent = input.agentType?.trim() || extractAgentFromCommand(input.command);
  const explicitSessionId = input.sessionId?.trim() || extractResumeSessionId(input.command);

  for (const dir of projectDirs) {
    const directMatch = tryResolveExplicitJsonl(explicitSessionId, dir, effectiveCwd, effectiveAgent, options?.nowMs);
    if (directMatch) return directMatch;
  }

  const redirectPath = extractRedirectJsonPath(input.command, effectiveCwd);
  const redirectCandidate = redirectPath ? readRedirectJson(redirectPath) : undefined;
  const redirectSessionId =
    typeof redirectCandidate?.payload.session_id === 'string' ? redirectCandidate.payload.session_id.trim() : undefined;
  for (const dir of projectDirs) {
    const fromRedirectId = tryResolveExplicitJsonl(redirectSessionId, dir, effectiveCwd, effectiveAgent, options?.nowMs);
    if (fromRedirectId) return fromRedirectId;
  }

  for (const dir of projectDirs) {
    const correlatedPath = findCorrelatedSessionFile(dir, input, effectiveCwd, effectiveAgent);
    if (correlatedPath) {
      const live = parseClaudeCliJsonlLive(correlatedPath, { agentType: effectiveAgent, nowMs: options?.nowMs });
      if (live) return live;
    }
  }

  if (redirectCandidate && redirectCandidate.payload.result !== undefined) {
    return buildRedirectJsonSnapshot(
      redirectCandidate.filePath,
      redirectCandidate.mtimeMs,
      redirectCandidate.payload,
      effectiveAgent,
    );
  }

  return {
    available: false,
    reason: 'Session log not found yet',
    isLikelyRunning: false,
    status: 'pending',
    toolCalls: [],
    turnCount: 0,
  };
}
