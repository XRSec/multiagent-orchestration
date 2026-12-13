/**
 * Purpose: Anti-recursion guard preventing local stdio MCP spawns from recursively launching MBot host or daemon binaries.
 * Context: Mirrors Claude Desktop nodeHost self-exec-blocked protection before child_process.spawn in StdioMcpPool.
 * Exports/Usage: Export SELF_EXEC_BLOCKED_CODE, SelfExecBlockedError, isSelfExecMcpCommand, and assertNotSelfExecMcpCommand.
 * Prerequisites: Node >= 22.18.0 (node:fs, node:path, node:process, erasableSyntaxOnly TS).
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const SELF_EXEC_BLOCKED_CODE = 'SELF_EXEC_BLOCKED' as const;

export interface McpSelfExecHostContext {
  readonly execPath?: string;
  readonly hostBinaryPath?: string;
  readonly daemonEntryPath?: string;
  readonly brokerCliPath?: string;
  readonly extraBlockedBinaries?: readonly string[];
}

export class SelfExecBlockedError extends Error {
  readonly code = SELF_EXEC_BLOCKED_CODE;
  readonly command: string;
  readonly reason: string;

  constructor(command: string, reason: string) {
    super(`Blocked stdio MCP self-execution (${SELF_EXEC_BLOCKED_CODE}) for "${command}": ${reason}`);
    this.name = 'SelfExecBlockedError';
    this.command = command;
    this.reason = reason;
  }
}

const SCRIPT_RUNTIME_BASENAMES = new Set([
  'node', 'nodejs', 'bun', 'deno', 'python', 'python3', 'npx', 'uvx', 'tsx',
]);
const TAURI_HOST_BASENAMES = new Set(['mbot-desktop', 'mbot', 'mbot-daemon', 'mbot-broker']);
const EXPLICIT_MCP_FLAGS = new Set(['--mcp', '--mcp-server', '--stdio-mcp', '--serve-mcp', '--run-mcp']);
const EXPLICIT_MCP_SUBCOMMANDS = new Set(['mcp', 'mcp-server', 'serve-mcp']);
const INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '-m']);
const DAEMON_BROKER_CLI_SUFFIXES = [
  'packages/daemon-server/src/cli.ts',
  'packages/daemon-server/dist/cli.js',
  'packages/agent-bridge/src/broker/cli.ts',
  'packages/agent-bridge/dist/broker/cli.js',
];

function stripBinarySuffix(name: string): string {
  return name.trim().toLowerCase().replace(/\.(?:exe|app|cmd|bat)$/i, '');
}

function tryRealpathSync(targetPath: string): string | undefined {
  try {
    return fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : undefined;
  } catch {
    return undefined;
  }
}

function resolveRefPath(rawPath: string | undefined): { resolved: string; real: string; base: string } | null {
  const trimmed = rawPath?.trim();
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  const real = tryRealpathSync(resolved) ?? resolved;
  return { resolved, real, base: stripBinarySuffix(path.basename(real)) };
}

function resolveCommandTarget(rawCommand: string): { raw: string; resolved?: string; real?: string; base: string } {
  const trimmed = rawCommand.trim();
  const isPathLike = trimmed.includes('/') || trimmed.includes('\\') || fs.existsSync(trimmed);
  if (!isPathLike) {
    return { raw: trimmed, base: stripBinarySuffix(path.basename(trimmed)) };
  }
  const resolved = path.resolve(trimmed);
  const real = tryRealpathSync(resolved) ?? resolved;
  return { raw: trimmed, resolved, real, base: stripBinarySuffix(path.basename(real)) };
}

function hasExplicitMcpSubcommand(args: readonly string[]): boolean {
  let sawSubcommand = false;
  for (const raw of args) {
    const token = raw.trim();
    const lower = token.toLowerCase();
    if (EXPLICIT_MCP_FLAGS.has(lower)) return true;
    if (!sawSubcommand && !token.startsWith('-') && !token.includes('/') && !token.includes('\\')) {
      sawSubcommand = true;
      if (EXPLICIT_MCP_SUBCOMMANDS.has(lower)) return true;
    }
  }
  return false;
}

function hasExternalScriptTarget(args: readonly string[]): boolean {
  const runnerSubcommands = new Set(['run', 'exec', 'x']);
  for (const raw of args) {
    const token = raw.trim();
    if (!token) continue;
    if (INLINE_EVAL_FLAGS.has(token)) return true;
    if (token.startsWith('-')) continue;
    if (runnerSubcommands.has(token.toLowerCase())) continue;
    return true;
  }
  return false;
}

function matchesRefPath(
  cmd: { resolved?: string; real?: string; base: string },
  ref: { resolved: string; real: string; base: string } | null,
  matchBareBasename: boolean,
): boolean {
  if (!ref) return false;
  if (cmd.real && cmd.real === ref.real) return true;
  if (cmd.resolved && cmd.resolved === ref.resolved) return true;
  return matchBareBasename && !cmd.resolved && cmd.base === ref.base;
}

function isDaemonOrBrokerEntryPath(candidate: string, hostContext?: McpSelfExecHostContext): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  const resolved = path.resolve(trimmed);
  const real = tryRealpathSync(resolved) ?? resolved;
  const normalized = real.split(path.sep).join('/').toLowerCase();
  if (DAEMON_BROKER_CLI_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
  const extraRefs = [hostContext?.daemonEntryPath, hostContext?.brokerCliPath]
    .map((p) => resolveRefPath(p))
    .filter((r): r is NonNullable<typeof r> => r !== null);
  return extraRefs.some((ref) => ref.real === real || ref.resolved === resolved);
}

function matchesBlockedHostBinary(
  cmd: { raw: string; resolved?: string; real?: string; base: string },
  hostContext?: McpSelfExecHostContext,
): string | null {
  const hostRef = resolveRefPath(hostContext?.hostBinaryPath ?? process.env.MBOT_HOST_BINARY_PATH);
  if (matchesRefPath(cmd, hostRef, !SCRIPT_RUNTIME_BASENAMES.has(cmd.base))) {
    return 'Command resolves to MBot host binary (MBOT_HOST_BINARY_PATH).';
  }
  if (TAURI_HOST_BASENAMES.has(cmd.base)) {
    return `Command "${cmd.base}" matches MBot desktop/daemon binary.`;
  }
  const extraMatched = (hostContext?.extraBlockedBinaries ?? []).some((item) => {
    const ref = resolveRefPath(item);
    return matchesRefPath(cmd, ref, true) || stripBinarySuffix(item) === cmd.base;
  });
  if (extraMatched) return `Command "${cmd.raw}" matches host-blocked binary.`;
  if (isDaemonOrBrokerEntryPath(cmd.real ?? cmd.resolved ?? cmd.raw, hostContext)) {
    return 'Command directly executes an MBot daemon/broker CLI entrypoint.';
  }
  return null;
}

function detectSelfExecReason(
  command: string,
  args: readonly string[],
  hostContext?: McpSelfExecHostContext,
): string | null {
  const trimmed = command.trim();
  if (!trimmed || hasExplicitMcpSubcommand(args)) return null;
  const cmd = resolveCommandTarget(trimmed);
  const hostReason = matchesBlockedHostBinary(cmd, hostContext);
  if (hostReason) return hostReason;

  const execRef = resolveRefPath(hostContext?.execPath ?? process.execPath);
  const matchesExec = matchesRefPath(cmd, execRef, false);
  const isRuntime = SCRIPT_RUNTIME_BASENAMES.has(cmd.base);
  if (matchesExec && (!isRuntime || !hasExternalScriptTarget(args))) {
    return 'Command recursively invokes the current process.execPath binary.';
  }
  if (isRuntime || matchesExec) {
    const hostRef = resolveRefPath(hostContext?.hostBinaryPath ?? process.env.MBOT_HOST_BINARY_PATH);
    for (const arg of args) {
      if (isDaemonOrBrokerEntryPath(arg, hostContext)) {
        return `Runner argument "${arg}" targets an MBot daemon/broker CLI entrypoint.`;
      }
      const argTarget = resolveCommandTarget(arg);
      if (matchesRefPath(argTarget, hostRef, false)) {
        return `Runner argument "${arg}" targets the MBot host binary.`;
      }
    }
  }
  return null;
}

export function isSelfExecMcpCommand(
  command: string,
  args: readonly string[] = [],
  hostContext?: McpSelfExecHostContext,
): boolean {
  return detectSelfExecReason(command, args, hostContext) !== null;
}

export function assertNotSelfExecMcpCommand(
  command: string,
  args: readonly string[] = [],
  hostContext?: McpSelfExecHostContext,
): void {
  const reason = detectSelfExecReason(command, args, hostContext);
  if (reason) {
    throw new SelfExecBlockedError(command, reason);
  }
}
