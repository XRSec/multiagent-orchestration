/**
 * Purpose: Detached SessionRunnerBroker server holding harness child processes across daemon hot restarts.
 * Context: Binds loopback TCP + optional UNIX domain socket, writes 0o600 broker.json, and routes NDJSON frames.
 * Exports/Usage: Export SessionRunnerBrokerServer and SessionRunnerBrokerServerOptions.
 * Prerequisites: Node >= 22.18.0, node:net, node:fs, ../contracts.ts, ./protocol.ts, and ./session-slot.ts.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  ImageAttachmentSchema,
  SessionRuntimeConfigPatchSchema,
  UserQuestionPolicySchema,
  type HarnessAdapter,
  type HarnessId,
  type ImageAttachment,
  type OpenPartnerSessionRequest,
} from '../contracts.ts';
import {
  BROKER_PROTOCOL_VERSION,
  asRecord,
  formatErrorMessage,
  resolveBrokerPaths,
  writeNdjsonFrame,
  type BrokerDiscoveryRecord,
  type BrokerPingResult,
  type BrokerRequestFrame,
  type BrokerResolvedPaths,
  type BrokerSessionDescriptor,
} from './protocol.ts';
import { ManagedBrokerSession } from './session-slot.ts';

export interface SessionRunnerBrokerServerOptions {
  stateDir: string;
  adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  host?: string;
  port?: number;
  token?: string;
  replayBufferCapacity?: number;
  onStopped?: () => void;
}

interface ClientConnection {
  readonly id: string;
  readonly socket: net.Socket;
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

function parseOptionalAttachments(raw: unknown): ImageAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw.map((item) => ImageAttachmentSchema.parse(item));
  return parsed.length > 0 ? parsed : undefined;
}

function optString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export class SessionRunnerBrokerServer {
  readonly #paths: BrokerResolvedPaths;
  readonly #adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  readonly #host: string;
  readonly #port: number;
  readonly #token: string;
  readonly #replayCapacity?: number;
  readonly #onStopped?: () => void;
  readonly #startedAt = new Date().toISOString();
  readonly #sessions = new Map<string, ManagedBrokerSession>();
  readonly #opening = new Map<string, Promise<BrokerSessionDescriptor>>();
  readonly #clients = new Set<ClientConnection>();
  #tcpServer?: net.Server;
  #unixServer?: net.Server;
  #discovery?: BrokerDiscoveryRecord;
  #stopped = false;
  #shutdownPromise?: Promise<void>;

  constructor(options: SessionRunnerBrokerServerOptions) {
    this.#paths = resolveBrokerPaths(options.stateDir);
    this.#adapters = options.adapters;
    this.#host = options.host ?? '127.0.0.1';
    this.#port = options.port ?? 0;
    this.#token = options.token ?? randomBytes(24).toString('hex');
    this.#replayCapacity = options.replayBufferCapacity;
    this.#onStopped = options.onStopped;
  }

  get discovery(): BrokerDiscoveryRecord | undefined {
    return this.#discovery;
  }

  async start(): Promise<BrokerDiscoveryRecord> {
    if (this.#discovery) return this.#discovery;
    fs.mkdirSync(this.#paths.stateDir, { recursive: true, mode: 0o700 });
    this.#tcpServer = net.createServer((sock) => this.#handleSocket(sock));
    await listenServer(this.#tcpServer, { host: this.#host, port: this.#port });
    const addr = this.#tcpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Broker TCP server failed to bind an ephemeral port');

    let boundSocketPath: string | undefined;
    if (this.#paths.socketPath) {
      fs.rmSync(this.#paths.socketPath, { force: true });
      const unixServer = net.createServer((sock) => this.#handleSocket(sock));
      await listenServer(unixServer, { path: this.#paths.socketPath });
      try { fs.chmodSync(this.#paths.socketPath, 0o600); } catch { /* Best-effort socket permissions. */ }
      this.#unixServer = unixServer;
      boundSocketPath = this.#paths.socketPath;
    }

    const record: BrokerDiscoveryRecord = {
      pid: process.pid,
      ...(boundSocketPath ? { socketPath: boundSocketPath } : {}),
      host: this.#host,
      port: addr.port,
      token: this.#token,
      startedAt: this.#startedAt,
      version: BROKER_PROTOCOL_VERSION,
    };
    this.#writeDiscoveryAtomically(record);
    this.#discovery = record;
    return record;
  }

  shutdown(options: { killSessions?: boolean } = {}): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#stopped = true;
    this.#shutdownPromise = this.#performShutdown(options.killSessions === true);
    return this.#shutdownPromise;
  }

  async #performShutdown(killSessions: boolean): Promise<void> {
    fs.rmSync(this.#paths.discoveryFilePath, { force: true });
    if (this.#paths.socketPath) fs.rmSync(this.#paths.socketPath, { force: true });
    if (killSessions) await this.#closeAllSessions();
    for (const client of [...this.#clients]) client.socket.destroy();
    this.#clients.clear();
    await Promise.allSettled([closeServer(this.#tcpServer), closeServer(this.#unixServer)]);
    this.#onStopped?.();
  }

  async #closeAllSessions(): Promise<void> {
    const slots = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(slots.map((slot) => slot.close()));
  }

  #writeDiscoveryAtomically(record: BrokerDiscoveryRecord): void {
    const tmpPath = path.join(this.#paths.stateDir, `broker.${process.pid}.${randomUUID()}.tmp`);
    fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.#paths.discoveryFilePath);
    try { fs.chmodSync(this.#paths.discoveryFilePath, 0o600); } catch { /* Best-effort file mode. */ }
  }

  #handleSocket(socket: net.Socket): void {
    const client: ClientConnection = { id: randomUUID(), socket, authenticated: false };
    this.#clients.add(client);
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on('line', (line) => { void this.#onClientLine(client, line); });
    rl.on('error', () => { /* Socket close handler performs subscriber cleanup. */ });
    const detach = () => {
      rl.close();
      this.#clients.delete(client);
      for (const slot of this.#sessions.values()) slot.removeSubscriber(client.id);
    };
    socket.once('close', detach);
    socket.on('error', () => { /* Socket close handler performs subscriber cleanup. */ });
  }

  async #onClientLine(client: ClientConnection, line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown> | undefined;
    try { parsed = asRecord(JSON.parse(trimmed)); } catch { return; }
    if (!parsed || parsed.kind !== 'req' || typeof parsed.id !== 'string' || typeof parsed.method !== 'string') return;
    const req: BrokerRequestFrame = { kind: 'req', id: parsed.id, method: parsed.method, params: parsed.params };
    try {
      const result = await this.#dispatchRequest(client, req.method, req.params);
      writeNdjsonFrame(client.socket, { kind: 'res', id: req.id, ok: true, ...(result !== undefined ? { result } : {}) });
      if (req.method === 'broker.shutdown') {
        const params = asRecord(req.params);
        setImmediate(() => {
          void this.shutdown({ killSessions: params?.killSessions === true });
        });
      }
    } catch (err) {
      writeNdjsonFrame(client.socket, { kind: 'res', id: req.id, ok: false, error: formatErrorMessage(err) });
    }
  }

  async #dispatchRequest(client: ClientConnection, method: string, params: unknown): Promise<unknown> {
    if (this.#stopped) throw new Error('Broker server is shutting down');
    const payload = asRecord(params) ?? {};
    if (method === 'auth') {
      if (payload.token !== this.#token) throw new Error('Invalid broker auth token');
      client.authenticated = true;
      return { authenticated: true };
    }
    if (!client.authenticated) throw new Error('Unauthorized: call auth first');
    return this.#dispatchAuthenticated(client, method, payload);
  }

  readonly #rpcHandlers = new Map<string, (client: ClientConnection, payload: Record<string, unknown>) => unknown>([
    ['broker.ping', () => ({
      ok: true, pid: process.pid, startedAt: this.#startedAt, sessionCount: this.#sessions.size, version: BROKER_PROTOCOL_VERSION,
    } satisfies BrokerPingResult)],
    ['broker.shutdown', (_c, p) => this.#handleBrokerShutdown(p)],
    ['session.list', () => ({ sessions: [...this.#sessions.values()].map((slot) => slot.getDescriptor()) })],
    ['session.open', async (_c, p) => ({ descriptor: await this.#handleSessionOpen(p.request as OpenPartnerSessionRequest) })],
    ['session.attach', (c, p) => this.#handleSessionAttach(c, p)],
    ['session.sendPrompt', (_c, p) => this.#handleSessionSendPrompt(p)],
    ['session.steer', (_c, p) => this.#handleSessionSteer(p)],
    ['session.respondPermission', (_c, p) => this.#handleSessionRespondPermission(p)],
    ['session.configure', (_c, p) => this.#requireSlot(p.daemonSessionId).updateSessionConfig(
      SessionRuntimeConfigPatchSchema.parse(asRecord(p.patch) ?? {}),
    )],
    ['session.abort', (_c, p) => this.#requireSlot(p.daemonSessionId).abort()],
    ['session.fork', (_c, p) => this.#handleSessionFork(p)],
    ['session.close', (_c, p) => this.#handleSessionClose(String(p.daemonSessionId ?? ''))],
  ]);

  async #dispatchAuthenticated(client: ClientConnection, method: string, payload: Record<string, unknown>): Promise<unknown> {
    const handler = this.#rpcHandlers.get(method);
    if (!handler) throw new Error(`Unknown broker RPC method "${method}"`);
    return handler(client, payload);
  }

  async #handleBrokerShutdown(payload: Record<string, unknown>): Promise<{ shuttingDown: boolean; killSessions: boolean }> {
    const killSessions = payload.killSessions === true;
    fs.rmSync(this.#paths.discoveryFilePath, { force: true });
    if (this.#paths.socketPath) fs.rmSync(this.#paths.socketPath, { force: true });
    if (killSessions) await this.#closeAllSessions();
    return { shuttingDown: true, killSessions };
  }

  #handleSessionSendPrompt(payload: Record<string, unknown>): unknown {
    const attachments = parseOptionalAttachments(payload.attachments);
    const turnId = optString(payload.turnId);
    return this.#requireSlot(payload.daemonSessionId).sendPrompt({
      ...(turnId !== undefined ? { turnId } : {}),
      text: String(payload.text ?? ''),
      ...(attachments ? { attachments } : {}),
    });
  }

  #handleSessionSteer(payload: Record<string, unknown>): unknown {
    const attachments = parseOptionalAttachments(payload.attachments);
    return this.#requireSlot(payload.daemonSessionId).steer({
      text: String(payload.text ?? ''),
      ...(attachments ? { attachments } : {}),
    });
  }

  #handleSessionRespondPermission(payload: Record<string, unknown>): unknown {
    const optionId = optString(payload.optionId);
    const cancelled = optBoolean(payload.cancelled);
    const customText = optString(payload.customText);
    const rawAnswers = asRecord(payload.answers);
    const answers = rawAnswers
      ? Object.fromEntries(Object.entries(rawAnswers).filter(([, v]) => typeof v === 'string')) as Record<string, string>
      : undefined;
    return this.#requireSlot(payload.daemonSessionId).respondPermission({
      requestId: String(payload.requestId ?? ''),
      ...(optionId !== undefined ? { optionId } : {}),
      ...(cancelled !== undefined ? { cancelled } : {}),
      ...(answers && Object.keys(answers).length > 0 ? { answers } : {}),
      ...(customText !== undefined ? { customText } : {}),
    });
  }

  #handleSessionFork(payload: Record<string, unknown>): unknown {
    const slot = this.#requireSlot(payload.daemonSessionId);
    const cwd = optString(payload.cwd);
    const forkAtMessageId = optString(payload.forkAtMessageId);
    return slot.forkExternalSession({
      sourceExternalSessionId: optString(payload.sourceExternalSessionId) ?? slot.getDescriptor().externalSessionId ?? '',
      ...(cwd !== undefined ? { cwd } : {}),
      ...(forkAtMessageId !== undefined ? { forkAtMessageId } : {}),
    });
  }

  async #handleSessionOpen(request: OpenPartnerSessionRequest | undefined): Promise<BrokerSessionDescriptor> {
    if (!request || !request.artifact) throw new Error('session.open requires a valid OpenPartnerSessionRequest');
    const daemonSessionId = request.daemonSessionId ?? request.sessionId ?? randomUUID();
    const existing = this.#sessions.get(daemonSessionId);
    if (existing && !existing.isClosed) return existing.getDescriptor();
    if (existing?.isClosed) this.#sessions.delete(daemonSessionId);

    const inflight = this.#opening.get(daemonSessionId);
    if (inflight) return inflight;

    const adapter = this.#adapters[request.artifact.harness];
    if (!adapter) throw new Error(`No harness adapter configured in broker for "${request.artifact.harness}"`);

    const openPromise = (async () => {
      const userQuestionPolicy = request.userQuestionPolicy !== undefined
        ? UserQuestionPolicySchema.parse(request.userQuestionPolicy)
        : undefined;
      const handle = await adapter.openSession({
        ...request,
        daemonSessionId,
        sessionId: daemonSessionId,
        ...(userQuestionPolicy !== undefined ? { userQuestionPolicy } : {}),
      });
      const slot = new ManagedBrokerSession({
        handle,
        cwd: request.cwd,
        replayCapacity: request.replayBufferCapacity ?? this.#replayCapacity,
        ...(userQuestionPolicy !== undefined ? { userQuestionPolicy } : {}),
      });
      this.#sessions.set(daemonSessionId, slot);
      return slot.getDescriptor();
    })();
    this.#opening.set(daemonSessionId, openPromise);
    try { return await openPromise; } finally { this.#opening.delete(daemonSessionId); }
  }

  #handleSessionAttach(client: ClientConnection, payload: Record<string, unknown>): unknown {
    const slot = this.#requireSlot(payload.daemonSessionId);
    const afterSeq = typeof payload.afterSeq === 'number' ? payload.afterSeq : 0;
    const { descriptor, currentTurnEvents, replayEvents } = slot.attachSubscriber(
      { id: client.id, send: (frame) => writeNdjsonFrame(client.socket, frame) },
      afterSeq,
    );
    for (const event of replayEvents) {
      writeNdjsonFrame(client.socket, { kind: 'event', daemonSessionId: slot.daemonSessionId, event });
    }
    return { descriptor, currentTurnEvents };
  }

  async #handleSessionClose(daemonSessionId: string): Promise<{ closed: boolean }> {
    const slot = this.#sessions.get(daemonSessionId);
    if (!slot) return { closed: false };
    this.#sessions.delete(daemonSessionId);
    await slot.close();
    return { closed: true };
  }

  #requireSlot(rawId: unknown): ManagedBrokerSession {
    const id = typeof rawId === 'string' ? rawId : '';
    const slot = this.#sessions.get(id);
    if (!slot) throw new Error(`Unknown broker session "${id}"`);
    return slot;
  }
}
