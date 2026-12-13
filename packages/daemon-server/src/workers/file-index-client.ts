/**
 * Purpose: Main-thread RPC client for fileIndexWorker with correlation IDs, unref hygiene, and in-process fallback.
 * Context: Provides typed async indexing, atomic staged-git swaps, fuzzy search, and clean worker termination.
 * Exports/Usage: Export FileIndexClient, createFileIndexClient, and client options/result types.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly) and ./file-index-worker.ts.
 */
import { Worker } from 'node:worker_threads';
import {
  FileIndexStore,
  type FileIndexEntry,
  type FileIndexRequest,
  type FileIndexResponse,
  type FileIndexSearchHit,
  type FileIndexStageInput,
  type FileIndexStats,
} from './file-index-worker.ts';

export interface FileIndexClientOptions {
  readonly unref?: boolean;
  readonly requestTimeoutMs?: number;
  readonly useWorker?: boolean;
  readonly onFallback?: (reason: string) => void;
}

export interface FileIndexCommitResult {
  readonly root: string;
  readonly committed: boolean;
  readonly count: number;
}

export interface FileIndexStageResult {
  readonly root: string;
  readonly stagedCount: number;
}

export interface FileIndexDiscardResult {
  readonly root: string;
  readonly discarded: boolean;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

class WorkerTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerTransportError';
  }
}

export class FileIndexClient {
  private readonly unrefWorker: boolean;
  private readonly requestTimeoutMs: number;
  private readonly useWorker: boolean;
  private readonly onFallback?: (reason: string) => void;

  private worker: Worker | null = null;
  private fallbackStore: FileIndexStore | null = null;
  private fallbackActive = false;
  private closing = false;
  private closed = false;
  private nextSeq = 0;
  private readonly pending = new Map<string, PendingRpc>();

  constructor(options: FileIndexClientOptions = {}) {
    this.unrefWorker = options.unref !== false;
    this.requestTimeoutMs = Math.max(250, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.useWorker = options.useWorker !== false;
    this.onFallback = options.onFallback;
    if (!this.useWorker) {
      this.fallbackActive = true;
    }
  }

  isWorkerActive(): boolean {
    return this.worker !== null && !this.closing && !this.closed;
  }

  isUsingFallback(): boolean {
    return this.fallbackActive;
  }

  async indexRoot(
    root: string,
    options: { readonly maxFiles?: number; readonly preferGit?: boolean } = {},
  ): Promise<FileIndexEntry[]> {
    return this.dispatch<FileIndexEntry[]>({
      id: this.nextId(),
      op: 'index-root',
      root,
      maxFiles: options.maxFiles,
      preferGit: options.preferGit,
    });
  }

  async refreshRoot(
    root: string,
    options: { readonly maxFiles?: number; readonly preferGit?: boolean } = {},
  ): Promise<FileIndexEntry[]> {
    return this.dispatch<FileIndexEntry[]>({
      id: this.nextId(),
      op: 'refresh-root',
      root,
      maxFiles: options.maxFiles,
      preferGit: options.preferGit,
    });
  }

  async getRootEntries(root: string, maxFiles?: number): Promise<FileIndexEntry[]> {
    return this.dispatch<FileIndexEntry[]>({
      id: this.nextId(),
      op: 'get-root-entries',
      root,
      maxFiles,
    });
  }

  async stageGitListing(input: FileIndexStageInput): Promise<FileIndexStageResult> {
    return this.dispatch<FileIndexStageResult>({
      id: this.nextId(),
      op: 'stage-git-listing',
      root: input.root,
      entries: input.entries,
      paths: input.paths,
      allowWalkFallback: input.allowWalkFallback,
      maxFiles: input.maxFiles,
    });
  }

  async commitStagedGit(root: string): Promise<FileIndexCommitResult> {
    return this.dispatch<FileIndexCommitResult>({
      id: this.nextId(),
      op: 'commit-staged-git',
      root,
    });
  }

  async discardStagedGit(root: string): Promise<FileIndexDiscardResult> {
    return this.dispatch<FileIndexDiscardResult>({
      id: this.nextId(),
      op: 'discard-staged-git',
      root,
    });
  }

  async search(
    query: string,
    options: { readonly roots?: readonly string[]; readonly limit?: number } = {},
  ): Promise<FileIndexSearchHit[]> {
    return this.dispatch<FileIndexSearchHit[]>({
      id: this.nextId(),
      op: 'search',
      query,
      roots: options.roots,
      limit: options.limit,
    });
  }

  async clearRoot(root?: string): Promise<void> {
    await this.dispatch({ id: this.nextId(), op: 'clear-root', root });
  }

  async stats(): Promise<FileIndexStats> {
    return this.dispatch<FileIndexStats>({ id: this.nextId(), op: 'stats' });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    const worker = this.worker;
    this.worker = null;
    this.rejectAllPending(new Error('FileIndexClient closed'));
    if (worker) {
      try {
        worker.postMessage({ id: this.nextId(), op: 'shutdown' } satisfies FileIndexRequest);
      } catch {
        // Ignore postMessage errors during shutdown.
      }
      await worker.terminate();
    }
    this.fallbackStore?.clearRoot();
    this.closing = false;
    this.closed = true;
  }

  async terminate(): Promise<void> {
    await this.close();
  }

  private nextId(): string {
    this.nextSeq += 1;
    return `fi-${this.nextSeq}`;
  }

  private getFallbackStore(): FileIndexStore {
    if (!this.fallbackStore) {
      this.fallbackStore = new FileIndexStore();
    }
    return this.fallbackStore;
  }

  private activateFallback(reason: string): void {
    if (!this.fallbackActive) {
      this.fallbackActive = true;
      this.onFallback?.(reason);
    }
    this.worker = null;
  }

  private ensureWorker(): Worker | null {
    if (this.closed || this.closing || this.fallbackActive || !this.useWorker) return null;
    if (this.worker) return this.worker;
    try {
      const worker = new Worker(new URL('./file-index-worker.ts', import.meta.url));
      worker.on('message', (msg: FileIndexResponse) => this.handleWorkerMessage(msg));
      worker.on('error', (err) => this.handleWorkerFailure(worker, `worker error: ${err.message}`));
      worker.on('exit', (code) => {
        if (this.closing || this.closed) return;
        this.handleWorkerFailure(worker, `worker exited unexpectedly (code ${code})`);
      });
      if (this.unrefWorker) worker.unref();
      this.worker = worker;
      return worker;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.activateFallback(`worker spawn failed: ${msg}`);
      return null;
    }
  }

  private handleWorkerFailure(worker: Worker, reason: string): void {
    if (this.worker === worker) {
      this.activateFallback(reason);
    }
    this.rejectAllPending(new WorkerTransportError(reason));
  }

  private handleWorkerMessage(msg: FileIndexResponse): void {
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (this.unrefWorker && this.pending.size === 0) {
      this.worker?.unref();
    }
    if (msg.ok) {
      entry.resolve(msg.data);
    } else {
      entry.reject(new Error(msg.error));
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
    if (this.unrefWorker) {
      this.worker?.unref();
    }
  }

  private sendWorkerRequest(worker: Worker, req: FileIndexRequest): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        if (this.unrefWorker && this.pending.size === 0) this.worker?.unref();
        reject(new WorkerTransportError(`fileIndexWorker request timed out (${req.op})`));
      }, this.requestTimeoutMs);
      timer.unref();
      if (this.unrefWorker && this.pending.size === 0) worker.ref();
      this.pending.set(req.id, { resolve, reject, timer });
      try {
        worker.postMessage(req);
      } catch (err) {
        this.pending.delete(req.id);
        clearTimeout(timer);
        if (this.unrefWorker && this.pending.size === 0) worker.unref();
        const message = err instanceof Error ? err.message : String(err);
        reject(new WorkerTransportError(`fileIndexWorker postMessage failed: ${message}`));
      }
    });
  }

  private async dispatch<T>(req: FileIndexRequest): Promise<T> {
    if (this.closed) {
      throw new Error('FileIndexClient is closed');
    }
    const worker = this.ensureWorker();
    if (!worker) {
      return (await this.getFallbackStore().handleRequest(req)) as T;
    }
    try {
      return (await this.sendWorkerRequest(worker, req)) as T;
    } catch (err) {
      if (err instanceof WorkerTransportError && !this.closing && !this.closed) {
        this.activateFallback(err.message);
        return (await this.getFallbackStore().handleRequest(req)) as T;
      }
      throw err;
    }
  }
}

export function createFileIndexClient(options: FileIndexClientOptions = {}): FileIndexClient {
  return new FileIndexClient(options);
}
