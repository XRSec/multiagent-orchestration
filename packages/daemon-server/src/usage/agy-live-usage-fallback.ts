/**
 * Purpose: Fail-open live Antigravity turn usage fallback via bounded steps.metadata protobuf SQLite lookup.
 * Context: Fills missing, zero-context, or partial ACP PromptResponse.usage during live turn completion and continuations.
 * Exports/Usage: Export needsLiveAgyUsageFallback, mergeLiveAgyUsage, and resolveLiveAgyTurnUsage from './agy-live-usage-fallback.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), @multiagent/agent-bridge/contracts, ./agy-usage-reader.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessId, TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import type { ImportSourceRoots } from '../imports/types.ts';
import { readAgyLatestStepSnapshotFromDb } from './agy-usage-reader.ts';

export const AGY_RAW_1M_CONTEXT_WINDOW = 1_048_576;
export const AGY_STANDARD_1M_CONTEXT_WINDOW = 1_000_000;
export const AGY_GEMINI4_WORKING_BUDGET = 512_000;
export const AGY_CLAUDE55_WORKING_BUDGET = 840_000;

const GEMINI4_MODEL_RE = /^(?:gemini-4(?:[.-]|$)|gemini-pro-orchestrator(?:[.-]|$))/;
const CLAUDE55_MODEL_RE = /^claude-(?:(?:opus|sonnet|haiku)-)?5[.-]5\b/;
const COMPACT_ENV_RE = /^(\d+(?:\.\d+)?)\s*([km])?$/i;

export function parseAgyAutoCompactOverride(raw?: string | number | null): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/[_,]/g, '');
  if (!cleaned) return undefined;
  const match = COMPACT_ENV_RE.exec(cleaned);
  if (!match) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const suffix = match[2]?.toLowerCase();
  const scale = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  const total = Math.floor(num * scale);
  return total > 0 ? total : undefined;
}

export function resolveAgyWorkingBudget(modelId?: string): number | undefined {
  const normalized = modelId?.trim().toLowerCase().split('/').pop() ?? '';
  if (!normalized) return undefined;
  if (GEMINI4_MODEL_RE.test(normalized)) return AGY_GEMINI4_WORKING_BUDGET;
  if (CLAUDE55_MODEL_RE.test(normalized)) return AGY_CLAUDE55_WORKING_BUDGET;
  return undefined;
}

export function calibrateAgyContextWindow(input: {
  readonly contextWindow?: number;
  readonly modelId?: string;
  readonly autoCompactOverride?: string | number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): number | undefined {
  const rawWindow =
    typeof input.contextWindow === 'number' && Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? Math.floor(input.contextWindow)
      : undefined;
  const explicitOverride = parseAgyAutoCompactOverride(
    input.autoCompactOverride ?? input.env?.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE,
  );
  if (explicitOverride !== undefined) {
    if (rawWindow !== undefined && rawWindow < AGY_STANDARD_1M_CONTEXT_WINDOW) {
      return Math.min(rawWindow, explicitOverride);
    }
    return explicitOverride;
  }
  const familyBudget = resolveAgyWorkingBudget(input.modelId);
  if (rawWindow === AGY_RAW_1M_CONTEXT_WINDOW || rawWindow === AGY_STANDARD_1M_CONTEXT_WINDOW) {
    return familyBudget ?? rawWindow;
  }
  return rawWindow ?? familyBudget;
}

export interface ResolveLiveAgyUsageInput {
  readonly harness: HarnessId;
  readonly externalSessionId?: string | null;
  readonly geminiDir?: string | null;
  readonly agyAccountId?: string | null;
  readonly stateDir?: string;
  readonly trajectoryRoots?: ImportSourceRoots;
  readonly explicitUsage?: TurnUsageMetrics;
  readonly priorContextTokens?: number;
  readonly modelId?: string;
  readonly autoCompactOverride?: string | number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function isSafeSegment(value?: string | null): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !trimmed.includes('..') && !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0');
}

function computeExplicitContextTokens(usage: TurnUsageMetrics): number {
  if (typeof usage.totalContextTokens === 'number' && Number.isFinite(usage.totalContextTokens)) {
    return Math.max(0, Math.floor(usage.totalContextTokens));
  }
  return (
    (usage.inputTokens ?? 0) +
    (usage.cacheReadInputTokens ?? 0) +
    (usage.cacheCreationInputTokens ?? 0)
  );
}

export function needsLiveAgyUsageFallback(
  usage?: TurnUsageMetrics,
  priorContextTokens?: number,
): boolean {
  if (!usage) return true;
  const ctx = computeExplicitContextTokens(usage);
  if (ctx <= 0) return true;
  if (
    usage.inputTokens === undefined ||
    usage.outputTokens === undefined ||
    usage.totalContextTokens === undefined
  ) {
    return true;
  }
  if (usage.inputTokens === 0 || usage.outputTokens === 0) return true;
  if (priorContextTokens !== undefined && priorContextTokens > 0 && ctx < priorContextTokens) {
    return true;
  }
  return false;
}

function maxOptionalMetric(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return Math.max(a ?? 0, b ?? 0);
}

export function mergeLiveAgyUsage(
  direct?: TurnUsageMetrics,
  fallback?: TurnUsageMetrics,
): TurnUsageMetrics | undefined {
  if (!fallback) return direct;
  if (!direct) return fallback;
  const inputTokens = maxOptionalMetric(direct.inputTokens, fallback.inputTokens);
  const outputTokens = maxOptionalMetric(direct.outputTokens, fallback.outputTokens);
  const cacheReadInputTokens = maxOptionalMetric(direct.cacheReadInputTokens, fallback.cacheReadInputTokens);
  const cacheCreationInputTokens = maxOptionalMetric(direct.cacheCreationInputTokens, fallback.cacheCreationInputTokens);
  const promptSum = (inputTokens ?? 0) + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0);
  const totalContextTokens = Math.max(
    direct.totalContextTokens ?? 0,
    fallback.totalContextTokens ?? 0,
    promptSum,
  );
  const contextWindow = direct.contextWindow ?? fallback.contextWindow;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    totalContextTokens,
  };
}

function addDbCandidate(out: string[], seen: Set<string>, variantDir: string, sessionId: string): void {
  if (!variantDir) return;
  const candidate = path.resolve(variantDir, 'conversations', `${sessionId}.db`);
  if (seen.has(candidate)) return;
  seen.add(candidate);
  out.push(candidate);
}

function addGeminiRootCandidates(out: string[], seen: Set<string>, geminiDir: string, sessionId: string): void {
  const trimmed = geminiDir.trim();
  if (!trimmed) return;
  addDbCandidate(out, seen, path.join(trimmed, 'antigravity-cli'), sessionId);
  addDbCandidate(out, seen, path.join(trimmed, 'antigravity'), sessionId);
}

function addStateDirCandidates(
  out: string[],
  seen: Set<string>,
  stateDir: string,
  agyAccountId: string | null | undefined,
  sessionId: string,
): void {
  const agyRoot = path.join(stateDir.trim(), 'engines', 'antigravity');
  if (isSafeSegment(agyAccountId)) {
    addGeminiRootCandidates(out, seen, path.join(agyRoot, 'accounts', agyAccountId.trim(), '.gemini'), sessionId);
  }
  addGeminiRootCandidates(out, seen, path.join(agyRoot, 'api-home', '.gemini'), sessionId);
  addGeminiRootCandidates(out, seen, path.join(agyRoot, 'home', '.gemini'), sessionId);
  const accountsDir = path.join(agyRoot, 'accounts');
  try {
    for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && isSafeSegment(entry.name)) {
        addGeminiRootCandidates(out, seen, path.join(accountsDir, entry.name, '.gemini'), sessionId);
      }
    }
  } catch {
    // Ignore unreadable accounts dir.
  }
}

function listCandidateDbPaths(input: ResolveLiveAgyUsageInput, sessionId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (input.geminiDir) addGeminiRootCandidates(out, seen, input.geminiDir, sessionId);
  const roots = input.trajectoryRoots;
  if (roots?.antigravityCliDir) addDbCandidate(out, seen, roots.antigravityCliDir, sessionId);
  if (roots?.antigravityDesktopDir) addDbCandidate(out, seen, roots.antigravityDesktopDir, sessionId);
  if (roots?.geminiRootDir) addGeminiRootCandidates(out, seen, roots.geminiRootDir, sessionId);
  const effectiveStateDir = input.stateDir?.trim() || roots?.stateDir?.trim();
  if (effectiveStateDir) {
    addStateDirCandidates(out, seen, effectiveStateDir, input.agyAccountId, sessionId);
  }
  const hasExplicitRoots = Boolean(
    input.geminiDir ||
    effectiveStateDir ||
    roots?.antigravityCliDir ||
    roots?.antigravityDesktopDir ||
    roots?.geminiRootDir,
  );
  if (!hasExplicitRoots) {
    addGeminiRootCandidates(out, seen, path.join(os.homedir(), '.gemini'), sessionId);
  }
  return out;
}

function applyCalibratedContextWindow(
  usage: TurnUsageMetrics | undefined,
  input: ResolveLiveAgyUsageInput,
  detectedModel?: string,
): TurnUsageMetrics | undefined {
  if (!usage) return undefined;
  const hasExplicitBudgetSignal =
    usage.contextWindow !== undefined ||
    input.modelId !== undefined ||
    input.autoCompactOverride !== undefined ||
    input.env?.AGY_CLI_AUTO_COMPACT_OVERRIDE !== undefined ||
    process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE !== undefined;
  if (!hasExplicitBudgetSignal) return usage;
  const calibrated = calibrateAgyContextWindow({
    contextWindow: usage.contextWindow,
    modelId: input.modelId ?? detectedModel,
    autoCompactOverride: input.autoCompactOverride,
    env: input.env,
  });
  return calibrated !== undefined ? { ...usage, contextWindow: calibrated } : usage;
}

export function resolveLiveAgyTurnUsage(input: ResolveLiveAgyUsageInput): TurnUsageMetrics | undefined {
  if (input.harness !== 'agy') return input.explicitUsage;
  if (!needsLiveAgyUsageFallback(input.explicitUsage, input.priorContextTokens)) {
    return applyCalibratedContextWindow(input.explicitUsage, input);
  }
  if (!isSafeSegment(input.externalSessionId)) {
    return applyCalibratedContextWindow(input.explicitUsage, input);
  }
  const sessionId = input.externalSessionId.trim();
  try {
    for (const dbPath of listCandidateDbPaths(input, sessionId)) {
      if (!fs.existsSync(dbPath)) continue;
      const snapshot = readAgyLatestStepSnapshotFromDb(dbPath);
      if (!snapshot) continue;
      if (snapshot.checkpointDetected && !snapshot.usage) {
        return applyCalibratedContextWindow(input.explicitUsage, input, snapshot.model);
      }
      if (snapshot.usage) {
        return applyCalibratedContextWindow(mergeLiveAgyUsage(input.explicitUsage, snapshot.usage), input, snapshot.model);
      }
    }
  } catch {
    // Fail open: never block turn completion on live usage fallback.
  }
  return applyCalibratedContextWindow(input.explicitUsage, input);
}
