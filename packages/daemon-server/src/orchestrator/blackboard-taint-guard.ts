/**
 * Purpose: Deterministic Beat-2 external taint detection and G-/U- digest patch guard for BlackboardCoordinator.
 * Context: Prevents untrusted web, browser, or third-party MCP tool outputs from polluting global/user digests while keeping E-seq, A-*, S-*, and W-* intact.
 * Exports/Usage: Export TurnTaintResult, FilteredDigestPatches, detectExternalTaintFromTurn, and filterTaintedDigestPatches.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/types.ts, and ./turn-trajectory.ts.
 */
import type { DigestPatch } from '../blackboard/types.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

export interface TurnTaintResult {
  readonly tainted: boolean;
  readonly matchedTools: readonly string[];
}

export interface FilteredDigestPatches {
  readonly allowed: DigestPatch[];
  readonly stripped: DigestPatch[];
}

const MAX_WALK_DEPTH = 4;
const TRUSTED_MCP_SERVERS = new Set(['mbot-runtime', 'mbot_runtime', 'mbot', 'aura']);
const UNTRUSTED_WEB_TOOLS = new Set([
  'web_fetch',
  'web_search',
  'read_url_content',
  'search_web',
  'webfetch',
  'websearch',
  'fetch_content',
  'source_check',
]);
const BROWSER_TOOL_RE = /^(?:ego-browser|prism-browser|playwright|puppeteer|browser)(?:$|[-_:/.])/i;
const GU_KEY_RE = /^[GU]-/i;

interface ToolCallShape {
  readonly toolName?: unknown;
  readonly canonicalName?: unknown;
  readonly name?: unknown;
  readonly kind?: unknown;
  readonly serverName?: unknown;
  readonly arguments?: Record<string, unknown>;
  readonly subagent?: { readonly toolCalls?: readonly unknown[] };
}

function readStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function isTrustedMcpServer(server: string): boolean {
  return TRUSTED_MCP_SERVERS.has(server.trim().toLowerCase());
}

function extractMcpPrefixServer(name: string): string | null {
  const match = /^mcp__([^_]+(?:[-_][^_]+)*?)(?:__|$)/i.exec(name);
  return match ? match[1] : null;
}

function isUntrustedToolName(name: string): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  if (UNTRUSTED_WEB_TOOLS.has(lower) || BROWSER_TOOL_RE.test(name)) return true;
  const mcpServer = extractMcpPrefixServer(name);
  return mcpServer !== null && !isTrustedMcpServer(mcpServer);
}

function isUntrustedMcpCall(call: ToolCallShape, toolName: string, canonicalName: string): boolean {
  const serverName = readStr(call.serverName);
  if (serverName && (call.kind === 'mcp' || BROWSER_TOOL_RE.test(serverName) || !isTrustedMcpServer(serverName))) {
    return !isTrustedMcpServer(serverName);
  }
  const lowerTool = toolName.toLowerCase();
  const lowerCanon = canonicalName.toLowerCase();
  if (lowerTool === 'call_mcp' || lowerCanon === 'call_mcp' || lowerCanon.endsWith('__call_mcp')) {
    const argServer = readStr(call.arguments?.server);
    return argServer.length > 0 && !isTrustedMcpServer(argServer);
  }
  return false;
}

function checkSingleToolCall(rawCall: unknown, matched: Set<string>): void {
  if (!rawCall || typeof rawCall !== 'object') return;
  const call = rawCall as ToolCallShape;
  const toolName = readStr(call.toolName) || readStr(call.name);
  const canonicalName = readStr(call.canonicalName);
  const tainted =
    isUntrustedToolName(toolName) ||
    isUntrustedToolName(canonicalName) ||
    isUntrustedMcpCall(call, toolName, canonicalName);
  if (tainted) {
    matched.add(toolName || canonicalName || readStr(call.serverName) || 'external_tool');
  }
}

function walkToolCalls(calls: readonly unknown[], matched: Set<string>, depth: number): void {
  if (depth > MAX_WALK_DEPTH) return;
  for (const rawCall of calls) {
    if (!rawCall || typeof rawCall !== 'object') continue;
    checkSingleToolCall(rawCall, matched);
    const nested = (rawCall as ToolCallShape).subagent?.toolCalls;
    if (Array.isArray(nested) && nested.length > 0) {
      walkToolCalls(nested, matched, depth + 1);
    }
  }
}

function extractTurnToolCalls(settled: ActiveTurnTracker | null): readonly unknown[] {
  if (!settled?.trajectory) return [];
  const traj = settled.trajectory as {
    snapshot?: () => { toolCalls?: readonly unknown[] };
    buildMeta?: (ts: string) => { trajectory?: { toolCalls?: readonly unknown[] } };
  };
  if (typeof traj.snapshot === 'function') {
    const snap = traj.snapshot();
    return Array.isArray(snap?.toolCalls) ? snap.toolCalls : [];
  }
  if (typeof traj.buildMeta === 'function') {
    const meta = traj.buildMeta(new Date().toISOString());
    return Array.isArray(meta?.trajectory?.toolCalls) ? meta.trajectory.toolCalls : [];
  }
  return [];
}

export function detectExternalTaintFromTurn(settled: ActiveTurnTracker | null): TurnTaintResult {
  const toolCalls = extractTurnToolCalls(settled);
  if (toolCalls.length === 0) return { tainted: false, matchedTools: [] };
  const matched = new Set<string>();
  walkToolCalls(toolCalls, matched, 0);
  const matchedTools = Array.from(matched);
  return { tainted: matchedTools.length > 0, matchedTools };
}

function isGuKeyId(keyId: string | undefined): boolean {
  return typeof keyId === 'string' && GU_KEY_RE.test(keyId.trim());
}

function isGuProtectedPatch(patch: DigestPatch): boolean {
  if (patch.scopeType === 'global') return true;
  if (patch.op === 'ADD') {
    return patch.prefix === 'G' || patch.prefix === 'U' || isGuKeyId(patch.keyId);
  }
  if (patch.op === 'SUPERSEDE') {
    return isGuKeyId(patch.targetKeyId) || isGuKeyId(patch.newKeyId);
  }
  return isGuKeyId(patch.targetKeyId);
}

export function filterTaintedDigestPatches(
  patches: readonly DigestPatch[],
  taintResult: TurnTaintResult,
): FilteredDigestPatches {
  if (!taintResult.tainted || patches.length === 0) {
    return { allowed: [...patches], stripped: [] };
  }
  const allowed: DigestPatch[] = [];
  const stripped: DigestPatch[] = [];
  for (const patch of patches) {
    if (isGuProtectedPatch(patch)) stripped.push(patch);
    else allowed.push(patch);
  }
  return { allowed, stripped };
}
