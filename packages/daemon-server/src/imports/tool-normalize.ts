/**
 * Purpose: Normalizes Antigravity and Claude Code tool invocations into NormalizedToolCall records.
 * Context: Handles polymorphic string/object tool arguments, MCP tool envelopes, and output truncation.
 * Exports/Usage: Export safeJsonParseObject, normalizeToolCall, and truncateToolOutput from './tool-normalize.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';

const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
const HEAD_SLICE_CHARS = 8_000;
const TAIL_SLICE_CHARS = 3_500;
const PATH_ARG_KEYS = [
  'Path', 'path', 'TargetFile', 'target_file', 'file_path', 'filePath',
  'AbsolutePath', 'absolute_path', 'file', 'File', 'uri', 'SearchPath', 'DirectoryPath',
] as const;

function stripSurroundingQuotes(raw: string): string {
  return raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

function sanitizePathArgs(args: Record<string, unknown>): Record<string, unknown> {
  let next: Record<string, unknown> | null = null;
  for (const key of PATH_ARG_KEYS) {
    const val = args[key];
    if (typeof val !== 'string') continue;
    const cleaned = stripSurroundingQuotes(val);
    if (cleaned !== val) {
      if (!next) next = { ...args };
      next[key] = cleaned;
    }
  }
  return next ?? args;
}

export function safeJsonParseObject(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw !== 'string') {
    return {};
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { rawText: trimmed };
  }
}

export function truncateToolOutput(raw: string, maxChars = DEFAULT_MAX_OUTPUT_CHARS): string {
  if (raw.length <= maxChars) {
    return raw;
  }
  const omitted = raw.length - HEAD_SLICE_CHARS - TAIL_SLICE_CHARS;
  if (omitted <= 0) {
    return raw.slice(0, maxChars);
  }
  return `${raw.slice(0, HEAD_SLICE_CHARS)}\n...[truncated ${omitted} chars]...\n${raw.slice(-TAIL_SLICE_CHARS)}`;
}

function readStringField(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function parseCallMcpTool(args: Record<string, unknown>): {
  kind: 'mcp' | 'native';
  canonicalName: string;
  serverName?: string;
  toolName: string;
  arguments: Record<string, unknown>;
} {
  const serverName = readStringField(args, ['server_name', 'serverName', 'server']);
  const toolName = readStringField(args, ['tool_name', 'toolName', 'name']) ?? 'call_mcp_tool';
  const nestedArgs = args.arguments ?? args.args ?? args.input;
  const resolvedArgs = nestedArgs !== undefined ? safeJsonParseObject(nestedArgs) : args;
  if (!serverName) {
    return { kind: 'mcp', canonicalName: toolName, toolName, arguments: resolvedArgs };
  }
  return {
    kind: 'mcp',
    canonicalName: `mcp:${serverName}:${toolName}`,
    serverName,
    toolName,
    arguments: resolvedArgs,
  };
}

function parseMcpPrefixedName(rawName: string, args: Record<string, unknown>): {
  kind: 'mcp' | 'native';
  canonicalName: string;
  serverName?: string;
  toolName: string;
  arguments: Record<string, unknown>;
} {
  const remainder = rawName.slice(4);
  const splitIdx = remainder.indexOf('_');
  if (splitIdx <= 0 || splitIdx === remainder.length - 1) {
    return { kind: 'native', canonicalName: rawName, toolName: rawName, arguments: args };
  }
  const serverName = remainder.slice(0, splitIdx);
  const toolName = remainder.slice(splitIdx + 1);
  return {
    kind: 'mcp',
    canonicalName: `mcp:${serverName}:${toolName}`,
    serverName,
    toolName,
    arguments: args,
  };
}

const SUMMARY_ARG_KEYS = ['toolSummary', 'tool_summary', 'toolAction', 'tool_action', 'description', 'Description', 'title', 'Title'] as const;

export function normalizeToolCall(input: {
  toolCallId: string;
  rawName: string;
  rawArgs: unknown;
  status?: NormalizedToolCall['status'];
}): NormalizedToolCall {
  const rawName = input.rawName.trim() || 'unknown_tool';
  const parsedArgs = safeJsonParseObject(input.rawArgs);
  const identity =
    rawName === 'call_mcp_tool'
      ? parseCallMcpTool(parsedArgs)
      : rawName.startsWith('mcp_')
        ? parseMcpPrefixedName(rawName, parsedArgs)
        : { kind: 'native' as const, canonicalName: rawName, toolName: rawName, arguments: parsedArgs };
  const summary = readStringField(identity.arguments, SUMMARY_ARG_KEYS) ?? readStringField(parsedArgs, SUMMARY_ARG_KEYS);
  return {
    toolCallId: input.toolCallId,
    canonicalName: identity.canonicalName,
    kind: identity.kind,
    ...(identity.serverName ? { serverName: identity.serverName } : {}),
    toolName: identity.toolName,
    ...(summary ? { summary } : {}),
    arguments: sanitizePathArgs(identity.arguments),
    status: input.status ?? 'pending',
  };
}
