/**
 * Purpose: Detached terminal-worker broker server keeping PTY sessions alive across daemon-server hot restarts.
 * Context: Wraps PtyManager, binds loopback TCP + optional 0600 UDS, persists 0600 terminal-broker.json, and routes NDJSON RPC.
 * Exports/Usage: Export TerminalBrokerServer and TerminalBrokerServerOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, node:fs, node:net, ../pty-manager.ts, ./terminal-broker-protocol.ts.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { CreateTerminalInputSchema } from '../../contracts-terminal.ts';
import { createPtyError } from '../pty-helpers.ts';
import { PtyManager, type PtySpawnFn } from '../pty-manager.ts';
import {
  TERMINAL_BROKER_PROTOCOL_VERSION,
  asRecord,
  formatErrorMessage,
  resolveTerminalBrokerPaths,
  serializeTerminalSessionEvent,
  verifyBrokerToken,
  writeTerminalBrokerFrame,
  type TerminalBrokerDescriptor,
  type TerminalBrokerPingResult,
  type TerminalBrokerRequestFrame,
  type TerminalBrokerResolvedPaths,
} from './terminal-broker-protocol.ts';

export interface TerminalBrokerServerOptions {
  readonly stateDir: string;
  readonly ptySpawn?: PtySpawnFn;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly host?: string;
  readonly port?: number;
  readonly token?: string;
  readonly exitedRetentionMs?: number;
  readonly reapIntervalMs?: number;
  readonly now?: () => number;
  readonly onStopped?: () => void;
}

interface ClientConnection {
  readonly id: string;
  readonly socket: net.Socket;
  readonly subscriptions: Map<string, () => void>;
  authenticated: boolean;
}

function listenServer(server: net.Server, target: { port: number; host: string } | { path: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => { server.off('listening', onListen); reject(err); };
    const onListen = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListen);
    if ('path' in target) server.listen(target.path);
    else server.listen(target.port, target.host);
  });
}

function closeServer(server: net.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function extractErrorMeta(err: unknown): { code?: string; status?: number } {
  if (!err || typeof err !== 'object') return {};
  const record = err as { code?: unknown; status?: unknown };
  return {
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
    ...(typeof record.status === 'number' ? { status: record.status } : {}),
  };
}

export class TerminalBrokerServer {
  readonly #paths: TerminalBrokerResolvedPaths;
  readonly #ptyManager: PtyManager;
  readonly #host: string;
  readonly #port: number;
  readonly #token: string;
  readonly #onStopped?: () => void;
  readonly #startedAt = new Date().toISOString();
  readonly #clients = new Set<ClientConnection>();
  #tcpServer?: net.Server;
  #unixServer?: net.Server;
  #descriptor?: TerminalBrokerDescriptor;
  #stopped = false;
  #shutdownPromise?: Promise<void>;

  constructor(options: TerminalBrokerServerOptions) {
    this.#paths = resolveTerminalBrokerPaths(options.stateDir);
    this.#ptyManager = new PtyManager({
      stateDir: this.#paths.stateDir,
      ptySpawn: options.ptySpawn,
      platform: options.platform,
      env: options.env,
      exitedRetentionMs: options.exitedRetentionMs,
      reapIntervalMs: options.reapIntervalMs,
      now: options.now,
    });
    this.#host = options.host ?? '127.0.0.1';
    this.#port = options.port ?? 0;
    this.#token = options.token ?? randomBytes(24).toString('hex');
    this.#onStopped = options.onStopped;
  }

  get descriptor(): TerminalBrokerDescriptor | undefined {
    return this.#descriptor;
  }

  async start(): Promise<TerminalBrokerDescriptor> {
    if (this.#descriptor) return this.#descriptor;
    fs.mkdirSync(this.#paths.stateDir, { recursive: true, mode: 0o700 });
    this.#tcpServer = net.createServer((sock) => this.#handleSocket(sock));
    await listenServer(this.#tcpServer, { host: this.#host, port: this.#port });
    const addr = this.#tcpServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Terminal broker TCP server failed to bind an ephemeral port');
    }
    const boundSocketPath = await this.#startUnixListener();
    const record: TerminalBrokerDescriptor = {
      version: TERMINAL_BROKER_PROTOCOL_VERSION,
      pid: process.pid,
      host: this.#host,
      port: addr.port,
      ...(boundSocketPath ? { socketPath: boundSocketPath } : {}),
      token: this.#token,
      startedAt: this.#startedAt,
    };
    this.#writeDescriptorAtomically(record);
    this.#descriptor = record;
    return record;
  }

  shutdown(options: { killSessions?: boolean } = {}): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#stopped = true;
    this.#shutdownPromise = this.#performShutdown(options.killSessions === true);
    return this.#shutdownPromise;
  }

  async #startUnixListener(): Promise<string | undefined> {
    if (!this.#paths.socketPath) return undefined;
    fs.rmSync(this.#paths.socketPath, { force: true });
    const unixServer = net.createServer((sock) => this.#handleSocket(sock));
    await listenServer(unixServer, { path: this.#paths.socketPath });
    try { fs.chmodSync(this.#paths.socketPath, 0o600); } catch { /* Best-effort socket permissions. */ }
    this.#unixServer = unixServer;
    return this.#paths.socketPath;
  }

  async #performShutdown(killSessions: boolean): Promise<void> {
    this.#cleanupDescriptorFiles();
    for (const client of [...this.#clients]) {
      this.#detachAllSubscriptions(client);
      client.socket.destroy();
    }
    this.#clients.clear();
    if (killSessions) this.#ptyManager.disposeAll();
    await Promise.allSettled([closeServer(this.#tcpServer), closeServer(this.#unixServer)]);
    this.#onStopped?.();
  }

  #cleanupDescriptorFiles(): void {
    fs.rmSync(this.#paths.descriptorFilePath, { force: true });
    if (this.#paths.socketPath) fs.rmSync(this.#paths.socketPath, { force: true });
  }

  #writeDescriptorAtomically(record: TerminalBrokerDescriptor): void {
    const tmpPath = path.join(this.#paths.stateDir, `terminal-broker.${process.pid}.${randomUUID()}.tmp`);
    fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.#paths.descriptorFilePath);
    try { fs.chmodSync(this.#paths.descriptorFilePath, 0o600); } catch { /* Best-effort file mode. */ }
  }

  #handleSocket(socket: net.Socket): void {
    const client: ClientConnection = {
      id: randomUUID(),
      socket,
      subscriptions: new Map(),
      authenticated: false,
    };
    this.#clients.add(client);
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on('line', (line) => { void this.#onClientLine(client, line); });
    rl.on('error', () => { /* Socket close handler performs subscription cleanup. */ });
    const detach = () => {
      rl.close();
      this.#clients.delete(client);
      this.#detachAllSubscriptions(client);
    };
    socket.once('close', detach);
    socket.on('error', () => { /* Socket close handler performs subscription cleanup. */ });
  }

  #detachAllSubscriptions(client: ClientConnection): void {
    for (const unsub of client.subscriptions.values()) {
      try { unsub(); } catch { /* Ignore subscription cleanup errors. */ }
    }
    client.subscriptions.clear();
  }

  async #onClientLine(client: ClientConnection, line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown> | undefined;
    try { parsed = asRecord(JSON.parse(trimmed)); } catch { return; }
    if (!parsed || parsed.kind !== 'req' || typeof parsed.id !== 'string' || typeof parsed.method !== 'string') return;
    const req: TerminalBrokerRequestFrame = { kind: 'req', id: parsed.id, method: parsed.method, params: parsed.params };
    try {
      const result = await this.#dispatchRequest(client, req.method, req.params);
      writeTerminalBrokerFrame(client.socket, {
        kind: 'res',
        id: req.id,
        ok: true,
        ...(result !== undefined ? { result } : {}),
      });
      if (req.method === 'broker.shutdown') {
        const params = asRecord(req.params);
        setImmediate(() => { void this.shutdown({ killSessions: params?.killSessions === true }); });
      }
    } catch (err) {
      writeTerminalBrokerFrame(client.socket, {
        kind: 'res',
        id: req.id,
        ok: false,
        error: formatErrorMessage(err),
        ...extractErrorMeta(err),
      });
    }
  }

  async #dispatchRequest(client: ClientConnection, method: string, params: unknown): Promise<unknown> {
    if (this.#stopped) throw new Error('Terminal broker server is shutting down');
    const payload = asRecord(params) ?? {};
    if (method === 'auth') {
      if (!verifyBrokerToken(this.#token, payload.token)) {
        throw createPtyError(401, 'UNAUTHORIZED', 'Invalid terminal broker auth token');
      }
      client.authenticated = true;
      return { authenticated: true };
    }
    if (!client.authenticated) throw createPtyError(401, 'UNAUTHORIZED', 'Unauthorized: call auth first');
    const handler = this.#rpcHandlers.get(method);
    if (!handler) throw new Error(`Unknown terminal broker RPC method "${method}"`);
    return handler(client, payload);
  }

  readonly #rpcHandlers = new Map<string, (client: ClientConnection, payload: Record<string, unknown>) => unknown>([
    ['broker.ping', () => this.#handlePing()],
    ['broker.shutdown', (_c, p) => this.#handleShutdown(p)],
    ['terminal.shells', () => this.#ptyManager.getShells()],
    ['terminal.list', (_c, p) => this.#handleList(p)],
    ['terminal.get', (_c, p) => ({ session: this.#ptyManager.getSession(String(p.id ?? '')) ?? null })],
    ['terminal.spawn', (_c, p) => this.#handleSpawn(p)],
    ['terminal.restart', (_c, p) => this.#handleRestart(p)],
    ['terminal.attach', (c, p) => this.#handleAttach(c, p)],
    ['terminal.detach', (c, p) => this.#handleDetach(c, p)],
    ['terminal.write', (_c, p) => this.#handleWrite(p)],
    ['terminal.resize', (_c, p) => this.#handleResize(p)],
    ['terminal.kill', (_c, p) => ({ killed: this.#ptyManager.killSession(String(p.id ?? '')) })],
    ['terminal.killByConversation', (_c, p) => ({
      killed: this.#ptyManager.killByConversation(String(p.conversationId ?? '')),
    })],
  ]);

  #handlePing(): TerminalBrokerPingResult {
    return {
      ok: true,
      pid: process.pid,
      startedAt: this.#startedAt,
      sessionCount: this.#ptyManager.listSessions().length,
      version: TERMINAL_BROKER_PROTOCOL_VERSION,
    };
  }

  #handleShutdown(payload: Record<string, unknown>): { shuttingDown: boolean; killSessions: boolean } {
    const killSessions = payload.killSessions === true;
    this.#cleanupDescriptorFiles();
    return { shuttingDown: true, killSessions };
  }

  #handleList(payload: Record<string, unknown>): { sessions: ReturnType<PtyManager['listSessions']> } {
    const conversationId = typeof payload.conversationId === 'string' && payload.conversationId.length > 0
      ? payload.conversationId
      : undefined;
    return { sessions: this.#ptyManager.listSessions(conversationId) };
  }

  async #handleSpawn(payload: Record<string, unknown>): Promise<{ session: ReturnType<PtyManager['getSession']> }> {
    const parsed = CreateTerminalInputSchema.safeParse(payload.input);
    if (!parsed.success) {
      throw createPtyError(400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
    }
    const session = await this.#ptyManager.createSession(parsed.data);
    return { session };
  }

  async #handleRestart(payload: Record<string, unknown>): Promise<{ session: ReturnType<PtyManager['getSession']> }> {
    const session = await this.#ptyManager.restartSession(String(payload.id ?? ''));
    return { session };
  }

  #handleAttach(client: ClientConnection, payload: Record<string, unknown>): {
    session: NonNullable<ReturnType<PtyManager['getSession']>>;
    replayBase64: string;
  } {
    const id = String(payload.id ?? '');
    if (!client.subscriptions.has(id)) {
      const unsub = this.#ptyManager.subscribeSession(id, (event) => {
        writeTerminalBrokerFrame(client.socket, {
          kind: 'event',
          terminalId: id,
          event: serializeTerminalSessionEvent(event),
        });
      });
      client.subscriptions.set(id, unsub);
    }
    const session = this.#ptyManager.getSession(id);
    if (!session) throw createPtyError(404, 'NOT_FOUND', `Terminal session not found: ${id}`);
    const replay = this.#ptyManager.getReplayBuffer(id);
    return { session, replayBase64: replay.toString('base64') };
  }

  #handleDetach(client: ClientConnection, payload: Record<string, unknown>): { detached: boolean } {
    const id = String(payload.id ?? '');
    const unsub = client.subscriptions.get(id);
    if (!unsub) return { detached: false };
    client.subscriptions.delete(id);
    unsub();
    return { detached: true };
  }

  #handleWrite(payload: Record<string, unknown>): { ok: true } {
    const id = String(payload.id ?? '');
    const dataBase64 = typeof payload.dataBase64 === 'string' ? payload.dataBase64 : '';
    this.#ptyManager.write(id, Buffer.from(dataBase64, 'base64'));
    return { ok: true };
  }

  #handleResize(payload: Record<string, unknown>): { session: ReturnType<PtyManager['resize']> } {
    const id = String(payload.id ?? '');
    const cols = Number(payload.cols);
    const rows = Number(payload.rows);
    return { session: this.#ptyManager.resize(id, cols, rows) };
  }
}
