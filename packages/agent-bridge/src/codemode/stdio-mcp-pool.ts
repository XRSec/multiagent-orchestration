/**
 * Purpose: Pooled Stdio MCP JSON-RPC 2.0 client with initialize handshake, tools/list, tools/call, and idle cleanup.
 * Context: Enables codemode tools.search_tools, describe_namespace, and call_mcp to invoke any stdio MCP server natively.
 * Exports/Usage: Export StdioMcpPool, StdioMcpPoolOptions, and StdioMcpToolDescriptor.
 * Prerequisites: Node >= 22.18.0 (node:child_process, erasableSyntaxOnly TS) and ../contracts.ts.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { RuntimeMcpBinding, StdioMcpServerSpec } from '../contracts.ts';
import {
  assertNotSelfExecMcpCommand,
  type McpSelfExecHostContext,
} from './mcp-self-exec-guard.ts';
import {
  attachProgressToken,
  createRenewableDeadline,
  extractMcpProgressNotification,
  type McpProgressCallback,
  type McpProgressInfo,
  type RenewableDeadline,
} from './mcp-progress-timeout.ts';

const PROTOCOL_VERSION = '2025-11-25';
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

export interface StdioMcpToolDescriptor {
  server: string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface StdioMcpPoolOptions {
  idleTimeoutMs?: number;
  hostContext?: McpSelfExecHostContext;
}

interface PendingRpc {
  method: string;
  progressToken?: string | number;
  onProgress?: McpProgressCallback;
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  deadline: RenewableDeadline;
}

interface PooledClient {
  key: string;
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, PendingRpc>;
  nextId: number;
  buffer: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  onActivity?: () => void;
  ready: Promise<void>;
  closed: boolean;
}

function buildPoolKey(spec: StdioMcpServerSpec): string {
  return JSON.stringify({
    command: spec.command,
    args: spec.args ?? [],
    cwd: spec.cwd ?? '',
    env: spec.env ?? {},
  });
}

function parseDescriptors(serverName: string, payload: Record<string, unknown>): StdioMcpToolDescriptor[] {
  const result = (payload.result ?? {}) as { tools?: unknown[] };
  const rawTools = Array.isArray(result.tools) ? result.tools : [];
  const descriptors: StdioMcpToolDescriptor[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== 'string') continue;
    descriptors.push({
      server: serverName,
      name: rec.name,
      ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
      ...(rec.inputSchema && typeof rec.inputSchema === 'object'
        ? { inputSchema: rec.inputSchema as Record<string, unknown> }
        : {}),
    });
  }
  return descriptors;
}

function handleProgressNotification(client: PooledClient, progress: McpProgressInfo): void {
  let matched = false;
  for (const pending of client.pending.values()) {
    const tokenMatches =
      progress.progressToken !== undefined
        ? pending.progressToken === progress.progressToken
        : pending.method === 'tools/call';
    if (!tokenMatches) continue;
    matched = true;
    pending.deadline.renew();
    pending.onProgress?.(progress);
  }
  if (matched) client.onActivity?.();
}

function handleStdoutChunk(client: PooledClient, chunk: Buffer): void {
  client.buffer += chunk.toString('utf8');
  let idx = client.buffer.indexOf('\n');
  while (idx !== -1) {
    const line = client.buffer.slice(0, idx).trim();
    client.buffer = client.buffer.slice(idx + 1);
    idx = client.buffer.indexOf('\n');
    if (!line) continue;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      msg = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (msg.id === undefined || msg.id === null) {
      const progress = extractMcpProgressNotification(msg);
      if (progress) handleProgressNotification(client, progress);
      continue;
    }
    const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
    if (!Number.isFinite(id)) continue;
    const pending = client.pending.get(id);
    if (!pending) continue;
    client.pending.delete(id);
    pending.deadline.clear();
    client.onActivity?.();
    if (msg.error != null) {
      pending.reject(new Error(`Stdio MCP error: ${JSON.stringify(msg.error)}`));
    } else {
      pending.resolve(msg);
    }
  }
}

export class StdioMcpPool {
  readonly #idleTimeoutMs: number;
  readonly #clients = new Map<string, PooledClient>();
  #hostContext?: McpSelfExecHostContext;
  #disposed = false;

  constructor(options: StdioMcpPoolOptions = {}) {
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#hostContext = options.hostContext;
  }

  setHostContext(hostContext?: McpSelfExecHostContext): void {
    this.#hostContext = hostContext;
  }

  async listTools(binding: RuntimeMcpBinding, timeoutMs: number): Promise<StdioMcpToolDescriptor[]> {
    const client = await this.#acquireClient(binding, timeoutMs);
    const payload = await this.#sendRequest(client, 'tools/list', {}, timeoutMs);
    return parseDescriptors(binding.name, payload);
  }

  async callTool(
    binding: RuntimeMcpBinding,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    options?: { onProgress?: McpProgressCallback },
  ): Promise<unknown> {
    const client = await this.#acquireClient(binding, timeoutMs);
    const { params, progressToken } = attachProgressToken(
      { name: toolName, arguments: args },
      `mbot-stdio-${client.nextId}`,
    );
    const payload = await this.#sendRequest(client, 'tools/call', params, timeoutMs, {
      progressToken,
      onProgress: options?.onProgress,
    });
    return payload.result;
  }

  release(binding: RuntimeMcpBinding): void {
    if (binding.effectiveSpec.type !== 'stdio') return;
    const key = buildPoolKey(binding.effectiveSpec);
    const client = this.#clients.get(key);
    if (client) this.#destroyClient(client, 'Stdio MCP client released');
  }

  dispose(): void {
    this.#disposed = true;
    for (const client of [...this.#clients.values()]) {
      this.#destroyClient(client, 'StdioMcpPool disposed');
    }
    this.#clients.clear();
  }

  async #acquireClient(binding: RuntimeMcpBinding, timeoutMs: number): Promise<PooledClient> {
    if (this.#disposed) throw new Error('StdioMcpPool has been disposed.');
    if (binding.effectiveSpec.type !== 'stdio') {
      throw new Error(`MCP server "${binding.name}" is not a stdio server.`);
    }
    const key = buildPoolKey(binding.effectiveSpec);
    let client = this.#clients.get(key);
    if (!client) {
      client = this.#spawnClient(key, binding.effectiveSpec, timeoutMs);
      this.#clients.set(key, client);
    }
    this.#touchIdleTimer(client);
    await client.ready;
    this.#touchIdleTimer(client);
    return client;
  }

  #spawnClient(key: string, spec: StdioMcpServerSpec, timeoutMs: number): PooledClient {
    assertNotSelfExecMcpCommand(spec.command, spec.args ?? [], this.#hostContext);
    const child = spawn(spec.command, spec.args ?? [], {
      cwd: spec.cwd,
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const client: PooledClient = {
      key,
      child,
      pending: new Map(),
      nextId: 1,
      buffer: '',
      onActivity: () => this.#touchIdleTimer(client),
      ready: Promise.resolve(),
      closed: false,
    };
    child.stdout.on('data', (chunk: Buffer) => handleStdoutChunk(client, chunk));
    child.stderr.on('data', () => {
      // Drain stderr to prevent child backpressure stalls.
    });
    child.on('error', (err) => this.#destroyClient(client, `Stdio MCP process error: ${err.message}`));
    child.on('exit', (code, signal) =>
      this.#destroyClient(client, `Stdio MCP process exited (code=${String(code)}, signal=${String(signal)})`),
    );
    client.ready = this.#initializeClient(client, timeoutMs);
    return client;
  }

  async #initializeClient(client: PooledClient, timeoutMs: number): Promise<void> {
    await this.#sendRequest(
      client,
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: 'mbot-codemode', version: '1.0.0' },
      },
      timeoutMs,
    );
    this.#sendNotification(client, 'notifications/initialized');
  }

  #sendNotification(client: PooledClient, method: string, params?: Record<string, unknown>): void {
    if (client.closed) return;
    const msg = params ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    client.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  #sendRequest(
    client: PooledClient,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    options?: { progressToken?: string | number; onProgress?: McpProgressCallback },
  ): Promise<Record<string, unknown>> {
    if (client.closed) return Promise.reject(new Error('Stdio MCP client is closed'));
    const id = client.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const deadline = createRenewableDeadline({
        timeoutMs,
        onTimeout: () => {
          client.pending.delete(id);
          reject(new Error(`Stdio MCP "${method}" timed out after ${timeoutMs}ms`));
        },
      });
      client.pending.set(id, {
        method,
        progressToken: options?.progressToken,
        onProgress: options?.onProgress,
        resolve,
        reject,
        deadline,
      });
      client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (err) => {
        if (!err) return;
        client.pending.delete(id);
        deadline.clear();
        reject(err);
      });
    });
  }

  #touchIdleTimer(client: PooledClient): void {
    if (client.idleTimer) clearTimeout(client.idleTimer);
    if (this.#idleTimeoutMs <= 0 || client.closed) return;
    client.idleTimer = setTimeout(() => {
      if (client.pending.size > 0) {
        this.#touchIdleTimer(client);
        return;
      }
      this.#destroyClient(client, 'Stdio MCP client idle timeout');
    }, this.#idleTimeoutMs);
    client.idleTimer.unref?.();
  }

  #destroyClient(client: PooledClient, reason: string): void {
    if (client.closed) return;
    client.closed = true;
    this.#clients.delete(client.key);
    if (client.idleTimer) clearTimeout(client.idleTimer);
    for (const [id, pending] of client.pending) {
      pending.deadline.clear();
      pending.reject(new Error(reason));
      client.pending.delete(id);
    }
    try {
      client.child.stdin.end();
    } catch {
      // Ignore stdin close errors during teardown.
    }
    if (!client.child.killed) {
      client.child.kill('SIGTERM');
    }
  }
}
