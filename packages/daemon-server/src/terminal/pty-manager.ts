/**
 * Purpose: Daemon-hosted PTY lifecycle manager with DI spawn, cwd validation, T80 safe-rm injection, and concurrency caps.
 * Context: Owns all interactive terminal sessions for web, desktop, and remote clients via node-pty + OutputCoalescer.
 * Exports/Usage: Export PtyManager, PtyInstance, PtySpawnFn, PtySpawnOptions, and TerminalSessionEvent.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, ../contracts-terminal.ts, ./pty-helpers.ts.
 */
import { randomBytes } from 'node:crypto';
import type { DaemonServiceFacade } from '../contracts.ts';
import {
  clampTerminalDimensions,
  MAX_INPUT_CHUNK_BYTES,
  MAX_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_CONVERSATION,
  type CreateTerminalInput,
  type TerminalProgressState,
  type TerminalSessionInfo,
  type TerminalShellInfo,
  type TerminalShellsResponse,
} from '../contracts-terminal.ts';
import { mergeSafeRmShimEnv } from '../orchestrator/safe-rm-shim.ts';
import { OscStreamParser, type OscParsedEvent } from './osc-parser.ts';
import { TerminalOutputCoalescer, TerminalReplayBuffer } from './output-coalescer.ts';
import {
  createDefaultPtySpawn,
  createPtyError,
  resolveValidatedTerminalCwd,
  type PtySpawnFn,
} from './pty-helpers.ts';
import { buildSanitizedTerminalEnv, resolveAvailableShells, resolveTargetShell } from './shell-resolver.ts';
import { TerminalBrokerAdapter } from './broker/terminal-broker-adapter.ts';
import {
  ensureTerminalWorkerBroker,
  type EnsureTerminalBrokerOptions,
  type TerminalBrokerClient,
} from './broker/terminal-broker-client.ts';

export type { PtySpawnFn };

export interface PtyDisposable {
  dispose(): void;
}

export interface PtyInstance {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly process: string;
  onData(listener: (data: string) => void): PtyDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): PtyDisposable;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface PtySpawnOptions {
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
  readonly cwd: string;
  readonly env: Record<string, string>;
}

export type TerminalSessionEvent =
  | { readonly type: 'data'; readonly chunk: Buffer }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: number | null; readonly exitedAt: string }
  | { readonly type: 'title'; readonly title: string }
  | { readonly type: 'cwd'; readonly cwd: string }
  | { readonly type: 'progress'; readonly progress: TerminalProgressState }
  | { readonly type: 'restarted'; readonly session: TerminalSessionInfo }
  | { readonly type: 'error'; readonly code: string; readonly message: string };

export type TerminalSessionListener = (event: TerminalSessionEvent) => void;

export interface PtyManagerOptions {
  readonly facade?: DaemonServiceFacade;
  readonly stateDir?: string;
  readonly ptySpawn?: PtySpawnFn;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exitedRetentionMs?: number;
  readonly reapIntervalMs?: number;
  readonly now?: () => number;
  readonly brokerAdapter?: TerminalBrokerAdapter;
}

export interface BrokerBackedPtyManagerOptions extends Omit<EnsureTerminalBrokerOptions, 'stateDir'> {
  readonly stateDir: string;
  readonly facade?: DaemonServiceFacade;
  readonly client?: TerminalBrokerClient;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exitedRetentionMs?: number;
  readonly now?: () => number;
}

interface ManagedSession {
  info: TerminalSessionInfo;
  readonly shell: TerminalShellInfo;
  pty: PtyInstance | null;
  readonly replay: TerminalReplayBuffer;
  readonly oscParser: OscStreamParser;
  coalescer: TerminalOutputCoalescer;
  readonly listeners: Set<TerminalSessionListener>;
  disposables: PtyDisposable[];
  conptyStartupPending: boolean;
}

const DEFAULT_EXITED_RETENTION_MS = 10 * 60 * 1000;
const DEFAULT_REAP_INTERVAL_MS = 60 * 1000;

export class PtyManager {
  readonly #facade?: DaemonServiceFacade;
  readonly #stateDir?: string;
  readonly #ptySpawn: PtySpawnFn;
  readonly #platform: NodeJS.Platform;
  readonly #env: NodeJS.ProcessEnv;
  readonly #exitedRetentionMs: number;
  readonly #now: () => number;
  readonly #brokerAdapter?: TerminalBrokerAdapter;
  readonly #sessions = new Map<string, ManagedSession>();
  readonly #reapTimer?: ReturnType<typeof setInterval>;

  constructor(options?: PtyManagerOptions) {
    this.#facade = options?.facade;
    this.#stateDir = options?.stateDir;
    this.#ptySpawn = options?.ptySpawn ?? createDefaultPtySpawn();
    this.#platform = options?.platform ?? process.platform;
    this.#env = options?.env ?? process.env;
    this.#exitedRetentionMs = options?.exitedRetentionMs ?? DEFAULT_EXITED_RETENTION_MS;
    this.#now = options?.now ?? (() => Date.now());
    this.#brokerAdapter = options?.brokerAdapter;
    if (!this.#brokerAdapter) {
      this.#reapTimer = setInterval(() => this.reapExpiredExited(), options?.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS);
      this.#reapTimer.unref();
    }
  }

  get isBrokerBacked(): boolean {
    return Boolean(this.#brokerAdapter);
  }

  get brokerClient(): TerminalBrokerClient | undefined {
    return this.#brokerAdapter?.client;
  }

  async shutdownBroker(options?: { killSessions?: boolean }): Promise<void> {
    if (this.#brokerAdapter) await this.#brokerAdapter.shutdownBroker(options);
    else this.disposeAll();
  }

  getShells(): TerminalShellsResponse {
    if (this.#brokerAdapter) return this.#brokerAdapter.getShells();
    return resolveAvailableShells({ platform: this.#platform, env: this.#env });
  }

  listSessions(conversationId?: string): TerminalSessionInfo[] {
    if (this.#brokerAdapter) return this.#brokerAdapter.listSessions(conversationId);
    this.reapExpiredExited();
    const out: TerminalSessionInfo[] = [];
    for (const record of this.#sessions.values()) {
      if (conversationId && record.info.conversationId !== conversationId) continue;
      out.push({ ...record.info });
    }
    return out;
  }

  getSession(id: string): TerminalSessionInfo | undefined {
    if (this.#brokerAdapter) return this.#brokerAdapter.getSession(id);
    const record = this.#sessions.get(id);
    return record ? { ...record.info } : undefined;
  }

  getReplayBuffer(id: string): Buffer {
    if (this.#brokerAdapter) return this.#brokerAdapter.getReplayBuffer(id);
    const record = this.#sessions.get(id);
    return record ? record.replay.snapshot() : Buffer.alloc(0);
  }

  async createSession(input: CreateTerminalInput): Promise<TerminalSessionInfo> {
    if (this.#brokerAdapter) return this.#brokerAdapter.createSession(input);
    this.reapExpiredExited();
    this.#assertCapacity(input.conversationId);
    const cwd = await resolveValidatedTerminalCwd(input.conversationId, input.cwd, this.#facade);
    const shell = resolveTargetShell(input.shellId, { platform: this.#platform, env: this.#env });
    const { cols, rows } = clampTerminalDimensions(input.cols, input.rows);
    const id = `term_${randomBytes(8).toString('hex')}`;
    const info: TerminalSessionInfo = {
      id,
      conversationId: input.conversationId,
      title: input.title?.trim() || shell.name,
      cwd,
      shellId: shell.id,
      shellName: shell.name,
      pid: null,
      cols,
      rows,
      status: 'running',
      exitCode: null,
      exitSignal: null,
      useSafeRmShim: Boolean(input.useSafeRmShim !== false && this.#stateDir),
      createdAt: new Date(this.#now()).toISOString(),
      exitedAt: null,
    };
    const replay = new TerminalReplayBuffer();
    const listeners = new Set<TerminalSessionListener>();
    const record: ManagedSession = {
      info,
      shell,
      pty: null,
      replay,
      oscParser: new OscStreamParser(),
      coalescer: this.#createCoalescer(replay, listeners),
      listeners,
      disposables: [],
      conptyStartupPending: this.#platform === 'win32',
    };
    this.#sessions.set(id, record);
    try { this.#spawnIntoRecord(record); }
    catch (err) { this.#sessions.delete(id); record.coalescer.dispose(); throw err; }
    return { ...record.info };
  }

  async restartSession(id: string): Promise<TerminalSessionInfo> {
    if (this.#brokerAdapter) return this.#brokerAdapter.restartSession(id);
    const record = this.#requireSession(id);
    if (record.info.status === 'exited') this.#assertCapacity(record.info.conversationId);
    this.#detachAndKillPty(record);
    record.coalescer.dispose();
    record.replay.clear();
    record.oscParser.reset();
    record.coalescer = this.#createCoalescer(record.replay, record.listeners);
    record.conptyStartupPending = this.#platform === 'win32';
    record.info = {
      ...record.info,
      status: 'running', pid: null, exitCode: null, exitSignal: null, exitedAt: null,
      liveCwd: undefined, progress: { state: 'hidden', progress: null },
    };
    this.#spawnIntoRecord(record);
    const snapshot = { ...record.info };
    this.#emit(record.listeners, { type: 'restarted', session: snapshot });
    return snapshot;
  }

  write(id: string, data: string | Buffer): void {
    if (this.#brokerAdapter) { this.#brokerAdapter.write(id, data); return; }
    const record = this.#requireSession(id);
    if (record.info.status !== 'running' || !record.pty) {
      throw createPtyError(409, 'TERMINAL_EXITED', 'Cannot write to an exited terminal session.');
    }
    const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    if (bytes > MAX_INPUT_CHUNK_BYTES) {
      throw createPtyError(413, 'INPUT_TOO_LARGE', `Input chunk exceeds ${MAX_INPUT_CHUNK_BYTES} byte limit.`);
    }
    if (bytes === 0) return;
    record.conptyStartupPending = false;
    record.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): TerminalSessionInfo {
    if (this.#brokerAdapter) return this.#brokerAdapter.resize(id, cols, rows);
    const record = this.#requireSession(id);
    const clamped = clampTerminalDimensions(cols, rows);
    record.info = { ...record.info, cols: clamped.cols, rows: clamped.rows };
    if (record.info.status === 'running' && record.pty) record.pty.resize(clamped.cols, clamped.rows);
    return { ...record.info };
  }

  killSession(id: string): boolean {
    if (this.#brokerAdapter) return this.#brokerAdapter.killSession(id);
    const record = this.#sessions.get(id);
    if (!record) return false;
    this.#detachAndKillPty(record);
    record.coalescer.dispose();
    record.listeners.clear();
    this.#sessions.delete(id);
    return true;
  }

  killByConversation(conversationId: string): number {
    if (this.#brokerAdapter) return this.#brokerAdapter.killByConversation(conversationId);
    let killed = 0;
    for (const [id, record] of this.#sessions.entries()) {
      if (record.info.conversationId === conversationId && this.killSession(id)) killed += 1;
    }
    return killed;
  }

  subscribeSession(id: string, listener: TerminalSessionListener): () => void {
    if (this.#brokerAdapter) return this.#brokerAdapter.subscribeSession(id, listener);
    const record = this.#requireSession(id);
    record.listeners.add(listener);
    return () => { record.listeners.delete(listener); };
  }

  reapExpiredExited(): number {
    if (this.#brokerAdapter) return this.#brokerAdapter.reapExpiredExited();
    const cutoff = this.#now() - this.#exitedRetentionMs;
    let reaped = 0;
    for (const [id, record] of this.#sessions.entries()) {
      if (record.info.status !== 'exited' || !record.info.exitedAt) continue;
      if (Date.parse(record.info.exitedAt) <= cutoff) {
        record.coalescer.dispose();
        record.listeners.clear();
        this.#sessions.delete(id);
        reaped += 1;
      }
    }
    return reaped;
  }

  disposeAll(): void {
    if (this.#reapTimer) clearInterval(this.#reapTimer);
    if (this.#brokerAdapter) {
      this.#brokerAdapter.disposeClientOnly();
      return;
    }
    for (const id of [...this.#sessions.keys()]) this.killSession(id);
  }

  #assertCapacity(conversationId: string): void {
    let globalRunning = 0;
    let convRunning = 0;
    for (const record of this.#sessions.values()) {
      if (record.info.status !== 'running') continue;
      globalRunning += 1;
      if (record.info.conversationId === conversationId) convRunning += 1;
    }
    if (globalRunning >= MAX_TERMINALS_GLOBAL) {
      throw createPtyError(409, 'MAX_TERMINALS_GLOBAL', `Global terminal limit (${MAX_TERMINALS_GLOBAL}) reached.`);
    }
    if (convRunning >= MAX_TERMINALS_PER_CONVERSATION) {
      throw createPtyError(409, 'MAX_TERMINALS_PER_CONVERSATION', `Per-conversation terminal limit (${MAX_TERMINALS_PER_CONVERSATION}) reached.`);
    }
  }

  #createCoalescer(replay: TerminalReplayBuffer, listeners: Set<TerminalSessionListener>): TerminalOutputCoalescer {
    return new TerminalOutputCoalescer({
      onFlush: (chunk) => {
        replay.append(chunk);
        this.#emit(listeners, { type: 'data', chunk });
      },
    });
  }

  #spawnIntoRecord(record: ManagedSession): void {
    const sanitized = buildSanitizedTerminalEnv({ baseEnv: this.#env, platform: this.#platform });
    const env = record.info.useSafeRmShim && this.#stateDir
      ? mergeSafeRmShimEnv({ stateDir: this.#stateDir, extraEnv: sanitized })
      : sanitized;
    const pty = this.#ptySpawn(record.shell.command, [...record.shell.args], {
      name: 'xterm-256color', cols: record.info.cols, rows: record.info.rows, cwd: record.info.cwd, env,
    });
    record.pty = pty;
    record.info = { ...record.info, pid: Number.isInteger(pty.pid) ? pty.pid : null };
    record.disposables = [
      pty.onData((raw) => this.#handlePtyData(record, raw)),
      pty.onExit((ev) => this.#handlePtyExit(record, ev)),
    ];
  }

  #handlePtyData(record: ManagedSession, raw: string): void {
    let text = raw;
    if (record.conptyStartupPending && text.includes('\x1b[2J')) {
      record.conptyStartupPending = false;
      text = text.replaceAll('\x1b[2J', '\x1b[22J');
    }
    this.#processOscEvents(record, record.oscParser.feed(text));
    record.coalescer.push(text);
  }

  #processOscEvents(record: ManagedSession, events: readonly OscParsedEvent[]): void {
    for (const ev of events) {
      if (ev.type === 'title' && ev.title !== record.info.title) {
        record.info = { ...record.info, title: ev.title };
        this.#emit(record.listeners, { type: 'title', title: ev.title });
      } else if (ev.type === 'cwd' && ev.cwd !== record.info.liveCwd) {
        record.info = { ...record.info, liveCwd: ev.cwd };
        this.#emit(record.listeners, { type: 'cwd', cwd: ev.cwd });
      } else if (ev.type === 'progress') {
        const prev = record.info.progress;
        if (prev?.state !== ev.progress.state || prev?.progress !== ev.progress.progress) {
          record.info = { ...record.info, progress: ev.progress };
          this.#emit(record.listeners, { type: 'progress', progress: ev.progress });
        }
      }
    }
  }

  #handlePtyExit(record: ManagedSession, ev: { exitCode: number; signal?: number }): void {
    record.coalescer.flushNow();
    this.#disposePtyListeners(record);
    record.pty = null;
    const exitedAt = new Date(this.#now()).toISOString();
    const code = Number.isInteger(ev.exitCode) ? ev.exitCode : null;
    const signal = typeof ev.signal === 'number' && Number.isInteger(ev.signal) ? ev.signal : null;
    record.info = { ...record.info, status: 'exited', pid: null, exitCode: code, exitSignal: signal, exitedAt };
    this.#emit(record.listeners, { type: 'exit', code, signal, exitedAt });
  }

  #detachAndKillPty(record: ManagedSession): void {
    this.#disposePtyListeners(record);
    if (!record.pty) return;
    try { record.pty.kill(); } catch { /* Ignore already-exited PTY kill errors. */ }
    record.pty = null;
  }

  #disposePtyListeners(record: ManagedSession): void {
    for (const d of record.disposables) { try { d.dispose(); } catch { /* Ignore disposable cleanup errors. */ } }
    record.disposables = [];
  }

  #requireSession(id: string): ManagedSession {
    const record = this.#sessions.get(id);
    if (!record) throw createPtyError(404, 'NOT_FOUND', `Terminal session not found: ${id}`);
    return record;
  }

  #emit(listeners: Set<TerminalSessionListener>, event: TerminalSessionEvent): void {
    for (const listener of listeners) { try { listener(event); } catch { /* Isolate subscriber errors. */ } }
  }
}

export async function createBrokerBackedPtyManager(options: BrokerBackedPtyManagerOptions): Promise<PtyManager> {
  const client = options.client ?? await ensureTerminalWorkerBroker(options);
  const adapter = new TerminalBrokerAdapter({
    client,
    facade: options.facade,
    platform: options.platform,
    env: options.env,
    exitedRetentionMs: options.exitedRetentionMs,
    now: options.now,
  });
  await adapter.adoptExistingSessions();
  return new PtyManager({
    facade: options.facade,
    stateDir: options.stateDir,
    platform: options.platform,
    env: options.env,
    exitedRetentionMs: options.exitedRetentionMs,
    now: options.now,
    brokerAdapter: adapter,
  });
}
