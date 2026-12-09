/**
 * Purpose: Materializes dedicated MBot gateway CLI launchers (`mbot-agy`/`mbot_agy`, `mbot-claude`/`mbot_claude`) and builds primary-session PATH/env overrides.
 * Context: Removes any stale bare `agy`/`claude` shims and routes explicit gateway CLI calls through ManagedHarnessManager + SessionRunnerBroker.
 * Exports/Usage: Export resolveCliTakeoverShimDir, materializeCliTakeoverShims, buildCliTakeoverEnv, and mergePrimaryCliTakeoverEnv.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../engines/engine-service.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EngineService } from '../engines/engine-service.ts';

export interface MaterializedCliShims {
  readonly shimDir: string;
  readonly mbotAgyPath: string;
  readonly mbotAgyUnderscorePath: string;
  readonly mbotClaudePath: string;
  readonly mbotClaudeUnderscorePath: string;
}

export interface BuildCliTakeoverEnvOptions {
  readonly stateDir: string;
  readonly daemonPort: number | string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly partnerId?: string;
  readonly basePath?: string;
}

export interface MergePrimaryTakeoverEnvOptions {
  readonly stateDir: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly extraEnv?: Record<string, string>;
  readonly engineService?: EngineService;
  readonly daemonPort?: number;
}

const STALE_BARE_SHIMS = ['agy', 'claude', 'agy.cmd', 'claude.cmd'] as const;

const SHIM_PARSER_SECTION = `const HELP_VERSION_TOKENS = new Set(['--help', '-h', '--version', '-v']);
const KNOWN_SKIP_FLAGS = new Set([
  '--append-system-prompt', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools',
  '--tools', '--max-turns', '--add-dir', '--fallback-model', '--session-id', '--resume', '-r',
  '--workspace', '--cwd', '--mcp-config', '--settings', '--setting-sources', '--plugin-dir',
  '--betas', '--json-schema', '--max-budget-usd', '--input-format', '--gemini-dir',
]);
const EFFORT_SET = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const OUTPUT_FORMAT_SET = new Set(['text', 'json', 'stream-json']);
const PERMISSION_MODE_MAP = {
  bypassPermissions: 'bypass', bypass: 'bypass',
  acceptEdits: 'accept-edits', 'accept-edits': 'accept-edits',
  auto: 'auto', default: 'default', plan: 'default',
};
function trimOrUndefined(raw) {
  const s = String(raw ?? '').trim();
  return s.length > 0 ? s : undefined;
}
const VALUE_FLAG_HANDLERS = {
  '--route': (st, v) => { st.routeId = trimOrUndefined(v); },
  '--provider': (st, v) => { st.providerId = trimOrUndefined(v); },
  '--account': (st, v) => { st.accountId = trimOrUndefined(v); },
  '--model': (st, v) => { st.model = trimOrUndefined(v); },
  '-m': (st, v) => { st.model = trimOrUndefined(v); },
  '--effort': (st, v) => { const n = String(v).trim().toLowerCase(); if (EFFORT_SET.has(n)) st.effort = n; },
  '--agent': (st, v) => { st.agentName = trimOrUndefined(v); },
  '--system-prompt-file': (st, v) => { st.systemPromptFile = v; },
  '--system-prompt': (st, v) => { st.systemPrompt = v; },
  '--name': (st, v) => { st.sessionName = trimOrUndefined(v); },
  '-n': (st, v) => { st.sessionName = trimOrUndefined(v); },
  '--role': (st, v) => { st.role = trimOrUndefined(v); },
  '--affair': (st, v) => { st.affairKey = trimOrUndefined(v); },
  '--affair-key': (st, v) => { st.affairKey = trimOrUndefined(v); },
  '--permission-mode': (st, v) => { st.permissionMode = PERMISSION_MODE_MAP[String(v).trim()] || st.permissionMode; },
  '--output-format': (st, v) => { const f = String(v).trim(); if (OUTPUT_FORMAT_SET.has(f)) st.outputFormat = f; },
};
function parseGatewayArgs(argv) {
  const state = { positionalArgs: [] };
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) { state.positionalArgs.push(token); continue; }
    if (token === '--') { afterDoubleDash = true; continue; }
    if (HELP_VERSION_TOKENS.has(token)) return null;
    const eqIdx = token.indexOf('=');
    const flag = eqIdx > 0 ? token.slice(0, eqIdx) : token;
    const inlineValue = eqIdx > 0 ? token.slice(eqIdx + 1) : undefined;
    if (flag === '-p' || flag === '--print') {
      if (inlineValue !== undefined) {
        if (inlineValue.length > 0 && state.printPromptArg === undefined) state.printPromptArg = inlineValue;
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-') && !HELP_VERSION_TOKENS.has(argv[i + 1])) {
        if (state.printPromptArg === undefined) state.printPromptArg = argv[i + 1];
        i += 1;
      }
      continue;
    }
    if (flag === '--dangerously-skip-permissions') { state.permissionMode = 'bypass'; continue; }
    const handler = VALUE_FLAG_HANDLERS[flag];
    if (handler) {
      const value = inlineValue !== undefined ? inlineValue : argv[i + 1];
      if (inlineValue === undefined && argv[i + 1] !== undefined) i += 1;
      if (value !== undefined) handler(state, value);
      continue;
    }
    if (KNOWN_SKIP_FLAGS.has(flag)) {
      if (inlineValue === undefined && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) i += 1;
      continue;
    }
    if (!token.startsWith('-')) state.positionalArgs.push(token);
  }
  const positionalPrompt = state.positionalArgs.length > 0 ? state.positionalArgs.join(' ') : undefined;
  state.promptArg = state.printPromptArg !== undefined ? state.printPromptArg : positionalPrompt;
  return state;
}`;

const SHIM_NETWORK_SECTION = `const TRANSIENT_NET_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ERR_SOCKET_CLOSED']);
function isTransientHttpStatus(statusCode) {
  return statusCode >= 500 && statusCode < 600;
}
function isTransientError(err) {
  if (!err) return false;
  const code = typeof err.code === 'string' ? err.code : (typeof err.cause?.code === 'string' ? err.cause.code : '');
  if (code && TRANSIENT_NET_CODES.has(code.toUpperCase())) return true;
  return String(err.message || err).toLowerCase().includes('socket hang up');
}
function getRetryDelayMs(attempt) {
  const custom = Number(process.env.MBOT_CLI_SHIM_RETRY_MS);
  if (Number.isFinite(custom) && custom > 0) return custom;
  return Math.min(1000, 250 * Math.max(1, attempt));
}
function postJson(port, reqPath, payloadObj) {
  const payload = JSON.stringify(payloadObj);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };
    const req = http.request({
      hostname: '127.0.0.1', port, path: reqPath, method: 'POST',
      headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', (err) => done(reject, err));
      res.on('aborted', () => done(reject, Object.assign(new Error('Response aborted'), { code: 'ECONNRESET' })));
      res.on('close', () => done(reject, Object.assign(new Error('Connection closed prematurely'), { code: 'ECONNRESET' })));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { done(resolve, { statusCode: res.statusCode || 0, body: raw ? JSON.parse(raw) : {} }); }
        catch { done(resolve, { statusCode: res.statusCode || 0, body: { ok: false, error: { message: raw } } }); }
      });
    });
    req.on('error', (err) => done(reject, err));
    req.end(payload);
  });
}
function readStdinBuffer() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', reject);
  });
}`;

const SHIM_RUNTIME_SECTION = `function failGateway(msg) {
  process.stderr.write('[' + CMD_NAME + '] ' + msg + '\\n');
  process.exit(1);
}
function printUsage() {
  const lines = [
    'Usage: ' + CMD_NAME + ' [options] [-p <prompt> | <prompt>]',
    '',
    'Dedicated MBot gateway launcher for harness "' + HARNESS + '" (via SessionRunnerBroker).',
    '',
    'Options:',
    '  --route <routeId>               Route via configured MBot Smart Route',
    '  --provider <providerId>         Pin specific API provider ID',
    '  --account <accountId>           Pin specific T37 AGY pool account ID',
    '  --model, -m <modelId>           Model ID (supports route:<id> or <providerId>:<modelId>)',
    '  --effort <level>                Effort level (minimal|low|medium|high|xhigh|max)',
    '  --agent <name>                  Built-in agent role profile (e.g. lo-worker, lo-scout)',
    '  --system-prompt <text>          Inline custom system prompt',
    '  --system-prompt-file <path>     Read custom system prompt from file',
    '  --name, -n <title>              Session/run display title',
    '  --role <role>                   Child role label',
    '  --affair, --affair-key <key>    Bind child run to Group Blackboard affairKey',
    '  --permission-mode <mode>        bypassPermissions|acceptEdits|auto|default|plan',
    '  --dangerously-skip-permissions  Alias for --permission-mode bypass',
    '  --output-format <fmt>           text | json | stream-json',
    '  -p, --print [<prompt>]          Prompt text (or pass positional prompt / pipe stdin)',
    '  -h, --help                      Show this help message',
  ];
  process.stdout.write(lines.join('\\n') + '\\n');
}
async function waitForRunCompletion(port, runId) {
  let attempt = 0;
  while (true) {
    try {
      const res = await postJson(port, '/api/managed-harnesses/wait', { runIds: [runId], timeoutMs: 45000 });
      if (isTransientHttpStatus(res.statusCode)) {
        attempt += 1;
        await new Promise((r) => setTimeout(r, getRetryDelayMs(attempt)));
        continue;
      }
      if (res.statusCode < 200 || res.statusCode >= 300 || !res.body?.ok) {
        const msg = res.body?.error?.message || ('HTTP ' + res.statusCode);
        return failGateway('Wait error: ' + msg);
      }
      attempt = 0;
      const runs = Array.isArray(res.body?.data?.runs) ? res.body.data.runs : [];
      const run = runs.find((r) => r && r.runId === runId) || runs[0];
      if (!run) return failGateway('Managed harness run not found: ' + runId);
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'aborted') return run;
    } catch (err) {
      if (!isTransientError(err)) return failGateway('Wait failed: ' + (err?.message || err));
      attempt += 1;
      await new Promise((r) => setTimeout(r, getRetryDelayMs(attempt)));
    }
  }
}
function resolveSystemPrompt(parsed) {
  const parts = [];
  if (parsed.systemPrompt) parts.push(parsed.systemPrompt);
  if (parsed.systemPromptFile) parts.push(fs.readFileSync(path.resolve(parsed.systemPromptFile), 'utf8'));
  return parts.length > 0 ? parts.join('\\n\\n') : undefined;
}
function buildSpawnPayload(parsed, prompt, parentConversationId, systemPrompt) {
  const parentThreadId = (process.env.MBOT_PARENT_THREAD_ID || '').trim();
  const parentPartnerId = (process.env.MBOT_PARENT_PARTNER_ID || '').trim();
  return {
    harness: HARNESS, prompt, cwd: process.cwd(), parentConversationId,
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(parentPartnerId ? { parentPartnerId } : {}),
    ...(parsed.routeId ? { routeId: parsed.routeId } : {}),
    ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
    ...(parsed.accountId ? { accountId: parsed.accountId } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.effort ? { effort: parsed.effort } : {}),
    ...(parsed.permissionMode ? { permissionMode: parsed.permissionMode } : {}),
    ...(parsed.agentName ? { agentName: parsed.agentName } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(parsed.sessionName ? { title: parsed.sessionName } : {}),
    ...(parsed.role ? { role: parsed.role } : {}),
    ...(parsed.affairKey ? { affairKey: parsed.affairKey } : {}),
    wait: false,
  };
}
async function main() {
  const argv = process.argv.slice(2);
  const parsed = parseGatewayArgs(argv);
  if (!parsed) {
    if ((argv.includes('--version') || argv.includes('-v')) && !argv.includes('--help') && !argv.includes('-h')) {
      process.stdout.write(CMD_NAME + ' (MBot gateway launcher)\\n');
      process.exit(0);
    }
    printUsage();
    process.exit(0);
  }
  const port = Number(process.env.MBOT_DAEMON_PORT);
  if (!Number.isInteger(port) || port <= 0) {
    return failGateway('MBot Daemon is unreachable (port ' + (process.env.MBOT_DAEMON_PORT || 'unset') + '). Refusing to bypass MBot gateway.');
  }
  const parentConversationId = (process.env.MBOT_PARENT_CONVERSATION_ID || '').trim() || 'standalone';
  let prompt = parsed.promptArg;
  if (prompt === undefined) {
    if (process.stdin.isTTY) return failGateway('Missing prompt. Provide -p/--print, a positional prompt, or pipe via stdin.');
    prompt = (await readStdinBuffer()).toString('utf8');
  }
  if (!prompt || !prompt.trim()) return failGateway('Empty prompt. Provide non-empty prompt text.');
  const systemPrompt = resolveSystemPrompt(parsed);
  let spawnRes;
  try {
    spawnRes = await postJson(port, '/api/managed-harnesses', buildSpawnPayload(parsed, prompt, parentConversationId, systemPrompt));
  } catch (err) {
    if (err && err.code === 'ECONNREFUSED') {
      return failGateway('MBot Daemon is unreachable (port ' + port + '). Refusing to bypass MBot gateway.');
    }
    return failGateway('Spawn request failed (port ' + port + '): ' + (err?.message || err) + '. Refusing to bypass MBot gateway.');
  }
  const runId = spawnRes.body?.data?.run?.runId;
  if (spawnRes.statusCode < 200 || spawnRes.statusCode >= 300 || !spawnRes.body?.ok || !runId) {
    const msg = spawnRes.body?.error?.message || ('HTTP ' + spawnRes.statusCode);
    return failGateway('Spawn rejected: ' + msg);
  }
  const run = await waitForRunCompletion(port, runId);
  const finalOutput = typeof run.finalOutput === 'string' ? run.finalOutput : (run.errorMessage || '');
  if (parsed.outputFormat === 'json') {
    process.stdout.write(JSON.stringify({
      ok: run.status === 'completed',
      runId,
      harness: HARNESS,
      model: run.model ?? run.resolvedModel,
      ...(run.providerId ? { providerId: run.providerId } : {}),
      ...(run.agyAccountId ? { agyAccountId: run.agyAccountId } : {}),
      ...(run.geminiDir ? { geminiDir: run.geminiDir } : {}),
      result: finalOutput,
    }) + '\\n');
  } else {
    process.stdout.write(finalOutput);
  }
  process.exit(run.status === 'completed' ? 0 : 1);
}
main().catch((err) => failGateway('Fatal error: ' + (err?.message || err)));`;

function buildLauncherScriptContent(harness: 'agy' | 'claude-code', cmdName: string): string {
  return [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import http from 'node:http';",
    "import path from 'node:path';",
    `const HARNESS = '${harness}';`,
    `const CMD_NAME = '${cmdName}';`,
    SHIM_PARSER_SECTION,
    SHIM_NETWORK_SECTION,
    SHIM_RUNTIME_SECTION,
    '',
  ].join('\n');
}

function writeFileIfChanged(filePath: string, content: string, executable = false): void {
  let same = false;
  try { same = fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content; } catch { same = false; }
  if (!same) fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: executable ? 0o755 : 0o644 });
  if (executable && process.platform !== 'win32') {
    try { if ((fs.statSync(filePath).mode & 0o777) !== 0o755) fs.chmodSync(filePath, 0o755); }
    catch { fs.chmodSync(filePath, 0o755); }
  }
}

export function resolveCliTakeoverShimDir(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'runtime', 'cli-shims');
}

export function materializeCliTakeoverShims(stateDir: string): MaterializedCliShims {
  const shimDir = resolveCliTakeoverShimDir(stateDir);
  fs.mkdirSync(shimDir, { recursive: true });
  for (const stale of STALE_BARE_SHIMS) {
    fs.rmSync(path.join(shimDir, stale), { recursive: true, force: true });
  }
  const mbotAgyPath = path.join(shimDir, 'mbot-agy');
  const mbotAgyUnderscorePath = path.join(shimDir, 'mbot_agy');
  const mbotClaudePath = path.join(shimDir, 'mbot-claude');
  const mbotClaudeUnderscorePath = path.join(shimDir, 'mbot_claude');
  writeFileIfChanged(path.join(shimDir, 'package.json'), '{"type":"module"}\n', false);
  writeFileIfChanged(mbotAgyPath, buildLauncherScriptContent('agy', 'mbot-agy'), true);
  writeFileIfChanged(mbotAgyUnderscorePath, buildLauncherScriptContent('agy', 'mbot_agy'), true);
  writeFileIfChanged(mbotClaudePath, buildLauncherScriptContent('claude-code', 'mbot-claude'), true);
  writeFileIfChanged(mbotClaudeUnderscorePath, buildLauncherScriptContent('claude-code', 'mbot_claude'), true);
  writeFileIfChanged(path.join(shimDir, 'mbot-agy.cmd'), '@echo off\r\nnode "%~dp0mbot-agy" %*\r\n', false);
  writeFileIfChanged(path.join(shimDir, 'mbot_agy.cmd'), '@echo off\r\nnode "%~dp0mbot_agy" %*\r\n', false);
  writeFileIfChanged(path.join(shimDir, 'mbot-claude.cmd'), '@echo off\r\nnode "%~dp0mbot-claude" %*\r\n', false);
  writeFileIfChanged(path.join(shimDir, 'mbot_claude.cmd'), '@echo off\r\nnode "%~dp0mbot_claude" %*\r\n', false);
  return {
    shimDir,
    mbotAgyPath,
    mbotAgyUnderscorePath,
    mbotClaudePath,
    mbotClaudeUnderscorePath,
  };
}

function stripShimDirFromPath(rawPath: string, shimDir: string): string {
  const resolvedShimDir = path.resolve(shimDir);
  return rawPath.split(path.delimiter).map((e) => e.trim()).filter((e) => e && path.resolve(e) !== resolvedShimDir).join(path.delimiter);
}

export function buildCliTakeoverEnv(options: BuildCliTakeoverEnvOptions): Record<string, string> {
  const { shimDir } = materializeCliTakeoverShims(options.stateDir);
  const cleanBasePath = stripShimDirFromPath(options.basePath ?? process.env.PATH ?? '', shimDir);
  const nextPath = cleanBasePath ? `${shimDir}${path.delimiter}${cleanBasePath}` : shimDir;
  return {
    PATH: nextPath,
    MBOT_DAEMON_PORT: String(options.daemonPort),
    MBOT_PARENT_CONVERSATION_ID: options.conversationId,
    MBOT_PARENT_THREAD_ID: options.threadId ?? '',
    MBOT_PARENT_PARTNER_ID: options.partnerId ?? '',
  };
}

function parsePositivePort(raw: number | string | undefined): number | undefined {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export function mergePrimaryCliTakeoverEnv(options: MergePrimaryTakeoverEnvOptions): Record<string, string> | undefined {
  const daemonPort = parsePositivePort(options.daemonPort) ?? parsePositivePort(process.env.MBOT_DAEMON_PORT);
  if (!daemonPort) return options.extraEnv;
  const takeoverEnv = buildCliTakeoverEnv({
    stateDir: options.stateDir,
    daemonPort,
    conversationId: options.conversationId,
    threadId: options.threadId,
    partnerId: options.partnerId,
    basePath: options.extraEnv?.PATH ?? process.env.PATH,
  });
  return { ...(options.extraEnv ?? {}), ...takeoverEnv };
}
