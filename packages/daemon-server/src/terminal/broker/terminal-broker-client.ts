/**
 * Purpose: NDJSON RPC client for the detached terminal-worker broker daemon.
 * Context: Provides typed terminal lifecycle RPC, replay hydration, live event streaming, and clean disconnect without killing PTYs.
 * Exports/Usage: Export TerminalBrokerClient and re-export launcher/descriptor helpers from './terminal-broker-launcher.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, node:net, node:readline, ./terminal-broker-protocol.ts.
 */
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type {
  CreateTerminalInput,
  TerminalSessionInfo,
  TerminalShellsResponse,
} from '../../contracts-terminal.ts';
import type { TerminalSessionListener } from '../pty-manager.ts';
import {
  asRecord,
  deserializeTerminalSessionEvent,
  writeTerminalBrokerFrame,
  type TerminalBrokerAttachResult,
  type TerminalBrokerDescriptor,
  type TerminalBrokerPingResult,
  type TerminalBrokerSerializedEvent,
} from './terminal-broker-protocol.ts';

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface AttachmentSubscription {
  readonly listener?: TerminalSessionListener;
}

export interface AttachedTerminalSession {
  readonly session: TerminalSessionInfo;
  readonly replay: Buffer;
  readonly unsubscribe: () => void;
}

function openSocket(target: { path: string } | { host: string; port: number }): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = 'path' in target
      ? net.createConnection(target.path)
      : net.createConnection(target.port, target.host);
    const onError = (err: Error) => { socket.destroy(); reject(err); };
    const onConnect = () => { socket.off('error', onError); resolve(socket); };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

async function connectWithDescriptor(descriptor: TerminalBrokerDescriptor): Promise<net.Socket> {
  if (descriptor.socketPath) {
    try {
      return await openSocket({ path: descriptor.socketPath });
    } catch {
      // Fall back to loopback TCP when Unix socket path is unavailable or stale.
    }
  }
  return openSocket({ host: descriptor.host, port: descriptor.port });
}

function buildRpcError(parsed: Record<string, unknown>): Error & { code?: string; status?: number } {
  const message = typeof parsed.error === 'string' ? parsed.error : 'Terminal broker RPC failed';
  const err = new Error(message) as Error & { code?: string; status?: number };
  if (typeof parsed.code === 'string') err.code = parsed.code;
  if (typeof parsed.status === 'number') err.status = parsed.status;
  return err;
}

export class TerminalBrokerClient {
  readonly #socket: net.Socket;
  readonly #rl: ReadlineInterface;
  readonly #pending = new Map<string, PendingRpc>();
  readonly #attachments = new Map<string, Set<AttachmentSubscription>>();
  #closed = false;

  private constructor(socket: net.Socket) {
    this.#socket = socket;
    this.#rl = createInterface({ input: socket, crlfDelay: Infinity });
    this.#rl.on('line', (line) => this.#handleLine(line));
    this.#rl.on('error', () => { /* Socket close listener cleans up pending RPCs. */ });
    socket.once('close', () => this.#onSocketClosed());
    socket.on('error', () => { /* Close listener cleans up pending RPCs. */ });
  }

  static async connect(descriptor: TerminalBrokerDescriptor): Promise<TerminalBrokerClient> {
    const socket = await connectWithDescriptor(descriptor);
    const client = new TerminalBrokerClient(socket);
    try {
      await client.request('auth', { token: descriptor.token });
      return client;
    } catch (err) {
      await client.closeClientOnly();
      throw err;
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  ping(): Promise<TerminalBrokerPingResult> {
    return this.request<TerminalBrokerPingResult>('broker.ping');
  }

  getShells(): Promise<TerminalShellsResponse> {
    return this.request<TerminalShellsResponse>('terminal.shells');
  }

  async listSessions(conversationId?: string): Promise<TerminalSessionInfo[]> {
    const res = await this.request<{ sessions: TerminalSessionInfo[] }>('terminal.list', {
      ...(conversationId ? { conversationId } : {}),
    });
    return res.sessions;
  }

  async getSession(id: string): Promise<TerminalSessionInfo | undefined> {
    const res = await this.request<{ session: TerminalSessionInfo | null }>('terminal.get', { id });
    return res.session ?? undefined;
  }

  async spawnSession(input: CreateTerminalInput): Promise<TerminalSessionInfo> {
    const res = await this.request<{ session: TerminalSessionInfo }>('terminal.spawn', { input });
    return res.session;
  }

  async restartSession(id: string): Promise<TerminalSessionInfo> {
    const res = await this.request<{ session: TerminalSessionInfo }>('terminal.restart', { id });
    return res.session;
  }

  async attachSession(id: string, listener?: TerminalSessionListener): Promise<AttachedTerminalSession> {
    const sub: AttachmentSubscription = { listener };
    this.#addAttachment(id, sub);
    try {
      const res = await this.request<TerminalBrokerAttachResult>('terminal.attach', { id });
      return {
        session: res.session,
        replay: Buffer.from(res.replayBase64, 'base64'),
        unsubscribe: () => this.#removeAttachment(id, sub),
      };
    } catch (err) {
      this.#removeAttachment(id, sub, false);
      throw err;
    }
  }

  async detachSession(id: string): Promise<boolean> {
    this.#attachments.delete(id);
    const res = await this.request<{ detached: boolean }>('terminal.detach', { id });
    return res.detached;
  }

  async write(id: string, data: string | Buffer): Promise<void> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    await this.request('terminal.write', { id, dataBase64: buf.toString('base64') });
  }

  async resize(id: string, cols: number, rows: number): Promise<TerminalSessionInfo> {
    const res = await this.request<{ session: TerminalSessionInfo }>('terminal.resize', { id, cols, rows });
    return res.session;
  }

  async killSession(id: string): Promise<boolean> {
    this.#attachments.delete(id);
    const res = await this.request<{ killed: boolean }>('terminal.kill', { id });
    return res.killed;
  }

  async killByConversation(conversationId: string): Promise<number> {
    const res = await this.request<{ killed: number }>('terminal.killByConversation', { conversationId });
    return res.killed;
  }

  async closeClientOnly(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#rejectPending(new Error('Terminal broker client disconnected'));
    this.#attachments.clear();
    this.#rl.close();
    this.#socket.destroy();
  }

  async shutdownBroker(options: { killSessions?: boolean } = {}): Promise<void> {
    if (!this.#closed) {
      await this.request('broker.shutdown', { killSessions: options.killSessions === true }).catch(() => {});
    }
    await this.closeClientOnly();
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    if (this.#closed || this.#socket.destroyed) {
      return Promise.reject(new Error(`Cannot send "${method}": terminal broker client is closed`));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: (value) => resolve(value as T), reject });
      writeTerminalBrokerFrame(this.#socket, {
        kind: 'req',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  #addAttachment(id: string, sub: AttachmentSubscription): void {
    let set = this.#attachments.get(id);
    if (!set) {
      set = new Set();
      this.#attachments.set(id, set);
    }
    set.add(sub);
  }

  #removeAttachment(id: string, sub: AttachmentSubscription, notifyServer = true): void {
    const set = this.#attachments.get(id);
    if (!set) return;
    set.delete(sub);
    if (set.size > 0) return;
    this.#attachments.delete(id);
    if (notifyServer && !this.#closed && !this.#socket.destroyed) {
      void this.request('terminal.detach', { id }).catch(() => {});
    }
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown> | undefined;
    try { parsed = asRecord(JSON.parse(trimmed)); } catch { return; }
    if (!parsed) return;
    if (parsed.kind === 'res' && typeof parsed.id === 'string') {
      this.#handleResponseFrame(parsed.id, parsed);
      return;
    }
    if (parsed.kind === 'event' && typeof parsed.terminalId === 'string' && parsed.event) {
      this.#handleEventFrame(parsed.terminalId, parsed.event as TerminalBrokerSerializedEvent);
    }
  }

  #handleResponseFrame(id: string, parsed: Record<string, unknown>): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (parsed.ok === true) pending.resolve(parsed.result);
    else pending.reject(buildRpcError(parsed));
  }

  #handleEventFrame(terminalId: string, rawEvent: TerminalBrokerSerializedEvent): void {
    const set = this.#attachments.get(terminalId);
    if (!set) return;
    const event = deserializeTerminalSessionEvent(rawEvent);
    for (const sub of [...set]) {
      if (!sub.listener) continue;
      try { sub.listener(event); } catch { /* Isolate subscriber errors. */ }
    }
  }

  #onSocketClosed(): void {
    this.#closed = true;
    this.#rejectPending(new Error('Terminal broker client socket closed'));
    this.#attachments.clear();
    this.#rl.close();
  }

  #rejectPending(err: Error): void {
    for (const pending of this.#pending.values()) pending.reject(err);
    this.#pending.clear();
  }
}

export {
  TERMINAL_BROKER_LIVE_UNREACHABLE_CODE,
  TerminalBrokerLiveUnreachableError,
  ensureTerminalWorkerBroker,
  isTerminalBrokerPidAlive,
  readTerminalBrokerDescriptor,
  tryConnectExistingTerminalBrokerWithRetry,
  type EnsureTerminalBrokerOptions,
  type TryConnectExistingTerminalBrokerResult,
} from './terminal-broker-launcher.ts';
