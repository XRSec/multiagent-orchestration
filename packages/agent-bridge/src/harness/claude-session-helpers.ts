/**
 * Purpose: Pure helper utilities for Claude Code stream-json parsing, permission resolution, and Ultracode flag-settings patching.
 * Context: Keeps ClaudeCodeHarnessAdapter compact while enforcing Ultracode + effortLevel co-preservation on config updates.
 * Exports/Usage: Export buildClaudeFlagSettingsPatch, resolveClaudePermissionPolicy, buildClaudeToolCall, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../gateway/index.ts, and ./claude-code-stdio-transport.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  NormalizedToolCall,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PermissionOption,
  PermissionPolicy,
  SessionPermissionMode,
  SessionRuntimeConfigPatch,
  TurnUsageMetrics,
} from '../contracts.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import { clampEffortForClaude, parseClaudeToolIdentity } from './claude-code-stdio-transport.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type DistributiveEventPayload = DistributiveOmit<
  NormalizedTurnEvent,
  'seq' | 'sessionId' | 'partnerId' | 'timestamp' | 'isReplay'
>;

export interface PendingClaudePermission {
  cliRequestId: string;
  originalInput: Record<string, unknown>;
  toolUseID?: string;
}

export const MAX_TRACKED_TOOL_CALLS = 2_000;
export const CLAUDE_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function pickNonNegInt(src: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = src[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return Math.floor(val);
  }
  return undefined;
}

function buildClaudeUsageMetrics(
  inputTokens: number | undefined,
  outputTokens: number | undefined,
  cacheReadInputTokens: number | undefined,
  cacheCreationInputTokens: number | undefined,
  explicitTotal: number | undefined,
): TurnUsageMetrics | undefined {
  const out: TurnUsageMetrics = {};
  let contextSum = 0;
  let hasContext = false;
  if (inputTokens !== undefined) { out.inputTokens = inputTokens; contextSum += inputTokens; hasContext = true; }
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cacheReadInputTokens !== undefined) { out.cacheReadInputTokens = cacheReadInputTokens; contextSum += cacheReadInputTokens; hasContext = true; }
  if (cacheCreationInputTokens !== undefined) { out.cacheCreationInputTokens = cacheCreationInputTokens; contextSum += cacheCreationInputTokens; hasContext = true; }
  const totalContextTokens = explicitTotal ?? (hasContext ? contextSum : undefined);
  if (totalContextTokens !== undefined) out.totalContextTokens = totalContextTokens;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseClaudeUsageObject(src: Record<string, unknown> | undefined): TurnUsageMetrics | undefined {
  if (!src) return undefined;
  return buildClaudeUsageMetrics(
    pickNonNegInt(src, ['input_tokens', 'inputTokens']),
    pickNonNegInt(src, ['output_tokens', 'outputTokens']),
    pickNonNegInt(src, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_tokens']),
    pickNonNegInt(src, ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cache_creation_tokens']),
    pickNonNegInt(src, ['total_context_tokens', 'totalContextTokens']),
  );
}

export function extractClaudeTurnUsage(frame: Record<string, unknown>): TurnUsageMetrics | undefined {
  return (
    parseClaudeUsageObject(asRecord(asRecord(frame.message)?.usage)) ??
    parseClaudeUsageObject(asRecord(frame.usage))
  );
}

export function extractTurnError(frame: Record<string, unknown>): { code: string; message: string } {
  const code = readString(frame.subtype) ?? 'TURN_ERROR';
  const errList = Array.isArray(frame.errors) ? frame.errors.map(String).join('; ') : undefined;
  return {
    code,
    message:
      readString(frame.result) ??
      readString(frame.error) ??
      readString(errList) ??
      'Claude Code turn failed',
  };
}

export function resolveClaudePermissionMode(
  request: OpenPartnerSessionRequest,
): SessionPermissionMode | undefined {
  return request.permissionMode ?? request.artifact.manifest?.defaultPermissionMode;
}

export function resolveClaudePermissionPolicy(
  request: OpenPartnerSessionRequest,
  defaultPolicy?: PermissionPolicy,
): PermissionPolicy {
  const mode = resolveClaudePermissionMode(request);
  if (mode === 'bypass') return 'auto-allow';
  if (mode !== undefined) return 'ask';
  return request.permissionPolicy ?? defaultPolicy ?? 'ask';
}

export function buildClaudeFlagSettingsPatch(input: {
  nextUltracode: boolean;
  patch: SessionRuntimeConfigPatch;
}): Record<string, unknown> | undefined {
  const { nextUltracode, patch } = input;
  if (patch.ultracode === undefined && patch.effortLevel === undefined) {
    return undefined;
  }
  const flagSettings: Record<string, unknown> = {};
  if (patch.ultracode !== undefined) {
    flagSettings.ultracode = patch.ultracode;
  } else if (nextUltracode) {
    // CRITICAL SDK INVARIANT: updating effortLevel without ultracode resets ultracode to false!
    flagSettings.ultracode = true;
  }
  if (patch.effortLevel !== undefined) {
    flagSettings.effortLevel = clampEffortForClaude(patch.effortLevel);
  }
  return flagSettings;
}

export function buildClaudeToolCall(
  block: Record<string, unknown>,
  allowedServerNames: readonly string[],
): NormalizedToolCall {
  const toolCallId = readString(block.id) ?? randomUUID();
  const identity = parseClaudeToolIdentity(readString(block.name) ?? 'unknown', allowedServerNames);
  return {
    toolCallId,
    canonicalName: identity.canonicalName,
    kind: identity.kind,
    ...(identity.serverName ? { serverName: identity.serverName } : {}),
    toolName: identity.toolName,
    arguments: asRecord(block.input) ?? {},
    status: 'running',
  };
}

export function buildClaudeToolResultUpdate(
  block: Record<string, unknown>,
  existing: NormalizedToolCall,
  resultBucket?: McpToolResultBucket,
): NormalizedToolCall {
  let output = block.content;
  if (output === undefined && existing.kind === 'mcp' && existing.serverName && resultBucket) {
    output = resultBucket.consume(existing.serverName, existing.toolName, existing.arguments);
  }
  return {
    ...existing,
    status: block.is_error === true ? 'failed' : 'completed',
    ...(output !== undefined ? { output } : {}),
  };
}

const CHARTER_FILES = ['CLAUDE.md', 'AGENTS.md'] as const;
const MAX_CHARTER_BYTES = 16 * 1024;

function readBoundedTextFile(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const bytesToRead = Math.min(stat.size, maxBytes);
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, 0);
    const content = buffer.subarray(0, bytesRead).toString('utf8').trim();
    if (!content) return undefined;
    return stat.size > maxBytes ? `${content}\n...[truncated]` : content;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Ignore close errors. */ }
    }
  }
}

export function loadWorkspaceCharter(cwd: string): string | undefined {
  if (!cwd) return undefined;
  const sections: string[] = [];
  for (const fileName of CHARTER_FILES) {
    const content = readBoundedTextFile(path.join(cwd, fileName), MAX_CHARTER_BYTES);
    if (content) sections.push(`## ${fileName}\n${content}`);
  }
  if (sections.length === 0) return undefined;
  return `<workspace_charter>\n${sections.join('\n\n')}\n</workspace_charter>`;
}
