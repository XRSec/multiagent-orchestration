/**
 * Purpose: Stdio NDJSON stream-json transport and spawn argument builder for Claude Code CLI sessions.
 * Context: Bridges ClaudeCodeHarnessAdapter to isolated `claude -p` child processes with strict MCP/prompt flags.
 * Exports/Usage: Export ClaudeStreamTransport, ClaudeStreamTransportFactory, buildClaudeCodeSpawnArgs, createStdioClaudeTransport.
 * Prerequisites: Node >= 22.18.0 (node:child_process, node:readline), erasableSyntaxOnly TS, and ../contracts.ts.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type {
  EffortLevel,
  ImageAttachment,
  RuntimeMcpBinding,
  SessionAgentMode,
  SessionPermissionMode,
} from '../contracts.ts';

export interface ClaudeSpawnSpec { command: string; args: string[]; cwd: string; env?: Record<string, string> }
export interface ClaudeTransportCloseInfo { code: number | null; signal: NodeJS.Signals | null; stderrTail: string; error?: Error }

export interface ClaudeStreamTransport {
  readonly pid?: number;
  send(frame: Record<string, unknown>): Promise<void>;
  onFrame(handler: (frame: Record<string, unknown>) => void): () => void;
  onClose(handler: (info: ClaudeTransportCloseInfo) => void): () => void;
  close(): Promise<void>;
}

export type ClaudeStreamTransportFactory = (spawnSpec: ClaudeSpawnSpec) => Promise<ClaudeStreamTransport>;

export interface ClaudeCodeSpawnOptions {
  systemPrompt?: string;
  systemPromptFile?: string;
  agentsFile?: string;
  allowedTools?: readonly string[];
  useDefaultAgent?: boolean;
  sessionMode?: SessionAgentMode;
  mcpBindings?: readonly RuntimeMcpBinding[];
  pluginDirs?: readonly string[];
  addDirs?: readonly string[];
  model?: string;
  resumeSessionId?: string;
  forkSession?: boolean;
  forkExternalSessionId?: string;
  sessionName?: string;
  permissionMode?: SessionPermissionMode;
  effortLevel?: EffortLevel;
  ultracode?: boolean;
  extraArgs?: readonly string[];
}

export type ClaudeMcpServerEntry =
  | { type: 'http'; url: string; headers?: Record<string, string> }
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> };

const FORBIDDEN_CLAUDE_FLAG_PATTERN =
  /^--(?:append-system-prompt|system-prompt-append|prompt-append|system-prompt|system-prompt-file|agents|setting-sources|mcp-config|strict-mcp-config|plugin-dir|tools|allowedTools|allowed-tools|disallowedTools|disallowed-tools|permission-mode|dangerously-skip-permissions|settings|name)(?:=|$)/i;
const CLOSE_GRACE_MS = 1_500;
const STDERR_TAIL_LIMIT = 2_048;
const MAX_CLAUDE_SESSION_NAME_LENGTH = 120;

export function sanitizeClaudeSessionName(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const collapsed = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CLAUDE_SESSION_NAME_LENGTH)
    .trim();
  return collapsed.length > 0 ? collapsed : undefined;
}

function buildClaudeSessionNameArgs(
  rawSessionName?: string,
  resumeSessionId?: string,
  forkSession?: boolean,
): string[] {
  if (resumeSessionId && !forkSession) return [];
  const sanitized = sanitizeClaudeSessionName(rawSessionName);
  return sanitized ? ['--name', sanitized] : [];
}

function validateClaudeExtraArgs(extraArgs: readonly string[]): void {
  for (const arg of extraArgs) {
    if (FORBIDDEN_CLAUDE_FLAG_PATTERN.test(arg.trim())) {
      throw new Error(`Forbidden Claude Code flag "${arg}": must enforce --system-prompt replacement and isolated --strict-mcp-config`);
    }
  }
}

function buildRepeatedFlagArgs(flag: string, values: readonly string[] = []): string[] {
  const args: string[] = [];
  const seen = new Set<string>();
  for (const rawValue of values) {
    const value = rawValue.trim();
    if (value.length > 0 && !seen.has(value)) {
      seen.add(value);
      args.push(flag, value);
    }
  }
  return args;
}

export function buildClaudeAddDirArgs(addDirs: readonly string[] = []): string[] {
  return buildRepeatedFlagArgs('--add-dir', addDirs);
}

export function serializeClaudeMcpServers(bindings: readonly RuntimeMcpBinding[] = []): Record<string, ClaudeMcpServerEntry> {
  const mcpServers: Record<string, ClaudeMcpServerEntry> = {};
  for (const binding of bindings) {
    const spec = binding.effectiveSpec;
    mcpServers[binding.name] = spec.type === 'http'
      ? { type: 'http', url: spec.url, ...(spec.headers !== undefined ? { headers: spec.headers } : {}) }
      : { type: 'stdio', command: spec.command, ...(spec.args !== undefined ? { args: spec.args } : {}), ...(spec.env !== undefined ? { env: spec.env } : {}) };
  }
  return mcpServers;
}

export function clampEffortForClaude(effort: EffortLevel): Exclude<EffortLevel, 'minimal'> {
  return effort === 'minimal' ? 'low' : effort;
}

export function buildClaudeSettingsJson(input: {
  ultracode?: boolean;
  effortLevel?: EffortLevel;
}): string | undefined {
  if (input.ultracode !== true && input.effortLevel === undefined) {
    return undefined;
  }
  const settingsObj: Record<string, unknown> = {
    ...(input.ultracode ? { ultracode: true } : {}),
    ...(input.effortLevel !== undefined
      ? { effortLevel: clampEffortForClaude(input.effortLevel) }
      : {}),
  };
  return JSON.stringify(settingsObj);
}

export function mapPermissionModeToClaudeWire(
  mode: SessionPermissionMode,
): 'default' | 'acceptEdits' | 'auto' {
  switch (mode) {
    case 'default':
    case 'bypass':
      // Keep stdio permission-prompt callbacks active; ClaudeSessionHandle auto-allows non-question tools.
      return 'default';
    case 'accept-edits':
      return 'acceptEdits';
    case 'auto':
      return 'auto';
  }
}

function buildClaudePermissionArgs(mode?: SessionPermissionMode): string[] {
  if (!mode) return [];
  return ['--permission-mode', mapPermissionModeToClaudeWire(mode)];
}

interface ValidatedClaudeSpawnParams {
  isMainAgent: boolean;
  trimmedPrompt: string | undefined;
  trimmedPromptFile: string | undefined;
  trimmedAgentsFile: string | undefined;
  model: string | undefined;
  resumeSessionId: string | undefined;
  extraArgs: readonly string[];
}

function optionalClaudeArg(raw: string | undefined, label: string) {
  const value = raw?.trim();
  if (raw !== undefined && !value) throw new Error(`${label} must be a non-empty string when specified for Claude Code spawn`);
  return value;
}

function validateClaudeSpawnOptions(options: ClaudeCodeSpawnOptions): ValidatedClaudeSpawnParams {
  const isMainAgent = Boolean(options.useDefaultAgent || options.sessionMode === 'main-agent');
  const trimmedPrompt = options.systemPrompt?.trim();
  const trimmedPromptFile = options.systemPromptFile?.trim();
  const trimmedAgentsFile = options.agentsFile?.trim();
  if (!isMainAgent && !trimmedPrompt && !trimmedPromptFile) {
    throw new Error('systemPrompt or systemPromptFile must be a non-empty string for Claude Code spawn');
  }
  const model = optionalClaudeArg(options.model, 'model');
  const resumeSessionId = optionalClaudeArg(options.resumeSessionId, 'resumeSessionId');
  const extraArgs = options.extraArgs ?? [];
  validateClaudeExtraArgs(extraArgs);
  return {
    isMainAgent,
    trimmedPrompt,
    trimmedPromptFile,
    trimmedAgentsFile,
    model,
    resumeSessionId,
    extraArgs,
  };
}

function buildClaudePromptArgs(params: ValidatedClaudeSpawnParams, rawSystemPrompt?: string): string[] {
  if (params.trimmedPromptFile) return ['--system-prompt-file', params.trimmedPromptFile];
  if (params.trimmedPrompt && rawSystemPrompt) return ['--system-prompt', rawSystemPrompt];
  return [];
}

function buildClaudeResumeArgs(resumeSessionId?: string, forkSession?: boolean, forkId?: string): string[] {
  if (!resumeSessionId) return [];
  if (!forkSession) return ['--resume', resumeSessionId];
  return ['--resume', resumeSessionId, '--fork-session', ...(forkId ? ['--session-id', forkId] : [])];
}

export function buildClaudeCodeSpawnArgs(options: ClaudeCodeSpawnOptions): string[] {
  const params = validateClaudeSpawnOptions(options);
  const runtimeMcpBindings = (options.mcpBindings ?? []).filter(
    (binding) => binding.name === 'mbot-runtime',
  );
  const mcpServers = serializeClaudeMcpServers(runtimeMcpBindings);
  const includeTools = !params.isMainAgent && options.allowedTools !== undefined;
  const settingsJson = buildClaudeSettingsJson({
    ultracode: options.ultracode,
    effortLevel: options.effortLevel,
  });

  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
    '--include-partial-messages', '--strict-mcp-config', '--setting-sources', '',
    '--disable-slash-commands', '--permission-prompt-tool=stdio', '--disallowedTools', 'Workflow',
    ...buildClaudePromptArgs(params, options.systemPrompt),
    ...(params.trimmedAgentsFile ? ['--agents', params.trimmedAgentsFile] : []),
    ...(params.model ? ['--model', params.model] : []),
    ...buildClaudeResumeArgs(params.resumeSessionId, options.forkSession, options.forkExternalSessionId),
    ...buildClaudeSessionNameArgs(options.sessionName, params.resumeSessionId, options.forkSession),
    ...(includeTools ? ['--tools', options.allowedTools!.join(',')] : []),
    ...buildRepeatedFlagArgs('--plugin-dir', options.pluginDirs),
    ...buildClaudeAddDirArgs(options.addDirs),
    ...buildClaudePermissionArgs(options.permissionMode),
    ...(settingsJson ? ['--settings', settingsJson] : []),
    '--mcp-config', JSON.stringify({ mcpServers }),
    ...params.extraArgs,
  ];
}

interface TransportState {
  child: ChildProcessWithoutNullStreams;
  rl: ReadlineInterface;
  frameHandlers: Set<(frame: Record<string, unknown>) => void>;
  closeHandlers: Set<(info: ClaudeTransportCloseInfo) => void>;
  closed: boolean;
  exited: boolean;
  closeNotified: boolean;
  closePromise?: Promise<void>;
  stderrTail: string;
}

function writeNdjson(state: TransportState, frame: Record<string, unknown>): Promise<void> {
  if (state.closed || state.exited || !state.child.stdin.writable) {
    return Promise.reject(new Error('Claude Code stdio transport is closed'));
  }
  const line = `${JSON.stringify(frame)}\n`;
  return new Promise<void>((resolve, reject) => {
    state.child.stdin.write(line, 'utf8', (err) => (err ? reject(err) : resolve()));
  });
}

function handleIncomingLine(state: TransportState, line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    parsed = raw as Record<string, unknown>;
  } catch {
    return;
  }
  for (const handler of [...state.frameHandlers]) {
    try { handler(parsed); } catch { /* Isolate frame subscriber errors from transport loop. */ }
  }
}

function notifyClose(state: TransportState, info: ClaudeTransportCloseInfo): void {
  if (state.closeNotified) return;
  state.closeNotified = true;
  for (const handler of [...state.closeHandlers]) {
    try { handler(info); } catch { /* Isolate close subscriber errors. */ }
  }
}

function closeTransportProcess(state: TransportState): Promise<void> {
  if (state.closePromise) return state.closePromise;
  state.closed = true;
  state.rl.close();
  try { state.child.stdin.end(); } catch { /* Ignore stdin end errors during shutdown. */ }
  if (state.exited) {
    state.closePromise = Promise.resolve();
    return state.closePromise;
  }
  state.closePromise = new Promise<void>((resolve) => {
    const forceTimer = setTimeout(() => { if (!state.exited) state.child.kill('SIGKILL'); }, CLOSE_GRACE_MS);
    state.child.once('exit', () => { clearTimeout(forceTimer); resolve(); });
    state.child.kill('SIGTERM');
  });
  return state.closePromise;
}

function buildTransportHandle(state: TransportState): ClaudeStreamTransport {
  return {
    ...(typeof state.child.pid === 'number' ? { pid: state.child.pid } : {}),
    send: (frame) => writeNdjson(state, frame),
    onFrame(handler) {
      state.frameHandlers.add(handler);
      return () => { state.frameHandlers.delete(handler); };
    },
    onClose(handler) {
      state.closeHandlers.add(handler);
      return () => { state.closeHandlers.delete(handler); };
    },
    close: () => closeTransportProcess(state),
  };
}

function waitForSpawn(child: ChildProcessWithoutNullStreams, state: TransportState): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    child.once('spawn', () => { settled = true; resolve(); });
    child.on('error', (err) => {
      if (!settled) { settled = true; reject(err); return; }
      notifyClose(state, { code: null, signal: null, stderrTail: state.stderrTail, error: err });
    });
  });
}

export const createStdioClaudeTransport: ClaudeStreamTransportFactory = async (
  spawnSpec: ClaudeSpawnSpec,
): Promise<ClaudeStreamTransport> => {
  const env = spawnSpec.env ? { ...process.env, ...spawnSpec.env } : process.env;
  const child = spawn(spawnSpec.command, spawnSpec.args, { cwd: spawnSpec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const state: TransportState = {
    child, rl, frameHandlers: new Set(), closeHandlers: new Set(),
    closed: false, exited: false, closeNotified: false, stderrTail: '',
  };

  child.stderr.on('data', (chunk: Buffer | string) => {
    const next = state.stderrTail + chunk.toString();
    state.stderrTail = next.length > STDERR_TAIL_LIMIT ? next.slice(-STDERR_TAIL_LIMIT) : next;
  });
  rl.on('line', (line) => handleIncomingLine(state, line));
  rl.on('error', () => { /* Child exit handler notifies close listeners. */ });
  child.stdin.on('error', () => { /* Ignore EPIPE if child closes stdin mid-write. */ });
  child.on('exit', (code, signal) => {
    state.exited = true;
    notifyClose(state, { code, signal, stderrTail: state.stderrTail });
  });

  await waitForSpawn(child, state);
  return buildTransportHandle(state);
};

export function buildUserPromptEnvelope(
  text: string,
  attachments?: readonly ImageAttachment[],
): Record<string, unknown> {
  if (attachments && attachments.length > 0) {
    const content: Array<Record<string, unknown>> = [
      ...(text.length > 0 ? [{ type: 'text', text }] : []),
      ...attachments.map((attachment) => ({
        type: 'image',
        source: {
          type: 'base64',
          media_type: attachment.mimeType,
          data: attachment.dataBase64,
        },
      })),
    ];
    return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
  }
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

export function buildControlDecisionEnvelope(
  cliRequestId: string, allow: boolean, originalInput: Record<string, unknown>, toolUseID?: string,
): Record<string, unknown> {
  const toolUseField = toolUseID !== undefined ? { toolUseID } : {};
  const response = allow
    ? { behavior: 'allow', updatedInput: originalInput, ...toolUseField }
    : { behavior: 'deny', message: 'Permission denied by operator', ...toolUseField };
  return { type: 'control_response', response: { subtype: 'success', request_id: cliRequestId, response } };
}

export function parseClaudeToolIdentity(
  rawName: string, allowedServerNames: readonly string[],
): { kind: 'mcp' | 'native'; canonicalName: string; serverName?: string; toolName: string } {
  const name = rawName.trim() || 'unknown';
  if (!name.startsWith('mcp__')) return { kind: 'native', canonicalName: name, toolName: name };
  const rest = name.slice(5);
  for (const server of [...allowedServerNames].sort((a, b) => b.length - a.length)) {
    if (rest.startsWith(`${server}__`)) {
      const toolName = rest.slice(server.length + 2) || 'unknown';
      return { kind: 'mcp', serverName: server, toolName, canonicalName: `mcp__${server}__${toolName}` };
    }
  }
  const sepIndex = rest.indexOf('__');
  if (sepIndex > 0) {
    const serverName = rest.slice(0, sepIndex);
    const toolName = rest.slice(sepIndex + 2) || 'unknown';
    return { kind: 'mcp', serverName, toolName, canonicalName: `mcp__${serverName}__${toolName}` };
  }
  return { kind: 'native', canonicalName: name, toolName: name };
}

