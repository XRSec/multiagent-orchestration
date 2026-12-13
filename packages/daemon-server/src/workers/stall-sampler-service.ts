/**
 * Purpose: Main-thread controller for the off-thread stallSamplerWorker event-loop watchdog.
 * Context: Tracks active route/turn counters and records bounded ring-buffer stall snapshots without keeping Node alive.
 * Exports/Usage: Export StallSamplerService, createStallSamplerService, and snapshot/counter/stats types.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly) and ./stall-sampler-worker.ts.
 */
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import type {
  StallSamplerPortAck,
  StallSamplerPortMessage,
  StallSamplerPortStall,
  StallSamplerWorkerControlMessage,
} from './stall-sampler-worker.ts';

export interface StallHeartbeatSample {
  readonly seq: number;
  readonly rttMs: number;
  readonly sampledAt: number;
  readonly stalled: boolean;
}

export interface StallSnapshot {
  readonly pingSeq: number;
  readonly durationMs: number;
  readonly detectedAt: number;
  readonly activeRouteCount: number;
  readonly activeTurnCount: number;
  readonly recentSamples: readonly StallHeartbeatSample[];
}

export interface StallActiveCounters {
  readonly activeRouteCount?: number;
  readonly activeTurnCount?: number;
}

export interface StallSamplerServiceOptions {
  readonly pollIntervalMs?: number;
  readonly stallThresholdMs?: number;
  readonly maxSnapshots?: number;
  readonly maxRecentSamples?: number;
  readonly onStall?: (snapshot: StallSnapshot) => void;
  readonly onWorkerError?: (error: Error) => void;
}

export interface StallSamplerStats {
  readonly running: boolean;
  readonly pollIntervalMs: number;
  readonly stallThresholdMs: number;
  readonly totalPings: number;
  readonly totalStalls: number;
  readonly snapshotCount: number;
  readonly activeRouteCount: number;
  readonly activeTurnCount: number;
}

interface MutableStallSnapshot {
  readonly pingSeq: number;
  durationMs: number;
  detectedAt: number;
  readonly activeRouteCount: number;
  readonly activeTurnCount: number;
  readonly recentSamples: readonly StallHeartbeatSample[];
}

const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_STALL_THRESHOLD_MS = 250;
const DEFAULT_MAX_SNAPSHOTS = 50;
const DEFAULT_MAX_RECENT_SAMPLES = 20;

function clampPositive(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.round(value));
}

function clampCounter(value: number | undefined, current: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return current;
  return Math.max(0, Math.round(value));
}

function cloneSnapshot(snapshot: MutableStallSnapshot): StallSnapshot {
  return {
    pingSeq: snapshot.pingSeq,
    durationMs: snapshot.durationMs,
    detectedAt: snapshot.detectedAt,
    activeRouteCount: snapshot.activeRouteCount,
    activeTurnCount: snapshot.activeTurnCount,
    recentSamples: snapshot.recentSamples.map((sample) => ({ ...sample })),
  };
}

export class StallSamplerService {
  readonly pollIntervalMs: number;
  readonly stallThresholdMs: number;
  readonly maxSnapshots: number;
  readonly maxRecentSamples: number;
  private readonly onStall?: (snapshot: StallSnapshot) => void;
  private readonly onWorkerError?: (error: Error) => void;

  private worker: Worker | null = null;
  private port: MessagePort | null = null;
  private running = false;
  private activeRouteCount = 0;
  private activeTurnCount = 0;
  private totalPings = 0;
  private totalStalls = 0;
  private readonly recentSamples: StallHeartbeatSample[] = [];
  private readonly snapshots: MutableStallSnapshot[] = [];

  constructor(options: StallSamplerServiceOptions = {}) {
    this.pollIntervalMs = clampPositive(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 5);
    this.stallThresholdMs = clampPositive(options.stallThresholdMs, DEFAULT_STALL_THRESHOLD_MS, 10);
    this.maxSnapshots = clampPositive(options.maxSnapshots, DEFAULT_MAX_SNAPSHOTS, 1);
    this.maxRecentSamples = clampPositive(options.maxRecentSamples, DEFAULT_MAX_RECENT_SAMPLES, 1);
    this.onStall = options.onStall;
    this.onWorkerError = options.onWorkerError;
  }

  start(): void {
    if (this.running) return;
    const workerUrl = new URL('./stall-sampler-worker.ts', import.meta.url);
    const worker = new Worker(workerUrl);
    const { port1, port2 } = new MessageChannel();

    port1.on('message', (msg: StallSamplerPortMessage) => this.handlePortMessage(msg));
    worker.on('error', (err) => this.handleWorkerError(err));
    worker.on('exit', () => {
      if (this.worker === worker) {
        this.worker = null;
        this.running = false;
      }
    });
    port1.unref();
    worker.unref();

    this.worker = worker;
    this.port = port1;
    this.running = true;

    const initMsg: StallSamplerWorkerControlMessage = {
      type: 'init',
      port: port2,
      pollIntervalMs: this.pollIntervalMs,
      stallThresholdMs: this.stallThresholdMs,
    };
    worker.postMessage(initMsg, [port2]);
  }

  async stop(): Promise<void> {
    this.running = false;
    const port = this.port;
    const worker = this.worker;
    this.port = null;
    this.worker = null;

    if (port) {
      port.removeAllListeners();
      try {
        port.close();
      } catch {
        // Ignore already-closed port.
      }
    }
    if (worker) {
      try {
        worker.postMessage({ type: 'stop' } satisfies StallSamplerWorkerControlMessage);
      } catch {
        // Worker may already be exiting.
      }
      await worker.terminate();
    }
  }

  async terminate(): Promise<void> {
    await this.stop();
  }

  setActiveCounters(counters: StallActiveCounters): void {
    this.activeRouteCount = clampCounter(counters.activeRouteCount, this.activeRouteCount);
    this.activeTurnCount = clampCounter(counters.activeTurnCount, this.activeTurnCount);
  }

  getActiveCounters(): { readonly activeRouteCount: number; readonly activeTurnCount: number } {
    return {
      activeRouteCount: this.activeRouteCount,
      activeTurnCount: this.activeTurnCount,
    };
  }

  getSnapshots(): StallSnapshot[] {
    return this.snapshots.map(cloneSnapshot);
  }

  clearSnapshots(): void {
    this.snapshots.length = 0;
  }

  isRunning(): boolean {
    return this.running;
  }

  getStats(): StallSamplerStats {
    return {
      running: this.running,
      pollIntervalMs: this.pollIntervalMs,
      stallThresholdMs: this.stallThresholdMs,
      totalPings: this.totalPings,
      totalStalls: this.totalStalls,
      snapshotCount: this.snapshots.length,
      activeRouteCount: this.activeRouteCount,
      activeTurnCount: this.activeTurnCount,
    };
  }

  private handlePortMessage(msg: StallSamplerPortMessage): void {
    if (msg.type === 'ping') {
      const now = Date.now();
      const rttMs = Math.max(0, now - msg.sentAtMs);
      this.totalPings += 1;
      this.pushRecentSample({
        seq: msg.seq,
        rttMs,
        sampledAt: now,
        stalled: rttMs >= this.stallThresholdMs,
      });
      this.port?.postMessage({ type: 'ack', seq: msg.seq, ackAtMs: now } satisfies StallSamplerPortAck);
      return;
    }
    if (msg.type === 'stall') {
      this.recordStallEvent(msg);
    }
  }

  private pushRecentSample(sample: StallHeartbeatSample): void {
    if (this.recentSamples.length >= this.maxRecentSamples) {
      this.recentSamples.shift();
    }
    this.recentSamples.push(sample);
  }

  private recordStallEvent(msg: StallSamplerPortStall): void {
    if (msg.phase === 'resolved') {
      const existing = this.snapshots.find((item) => item.pingSeq === msg.pingSeq);
      if (existing) {
        existing.durationMs = Math.max(existing.durationMs, msg.durationMs);
        existing.detectedAt = msg.detectedAt;
        return;
      }
    }

    const entry: MutableStallSnapshot = {
      pingSeq: msg.pingSeq,
      durationMs: msg.durationMs,
      detectedAt: msg.detectedAt,
      activeRouteCount: this.activeRouteCount,
      activeTurnCount: this.activeTurnCount,
      recentSamples: this.recentSamples.map((sample) => ({ ...sample })),
    };
    if (this.snapshots.length >= this.maxSnapshots) {
      this.snapshots.shift();
    }
    this.snapshots.push(entry);
    this.totalStalls += 1;
    this.onStall?.(cloneSnapshot(entry));
  }

  private handleWorkerError(err: unknown): void {
    this.running = false;
    const normalized = err instanceof Error ? err : new Error(String(err));
    this.onWorkerError?.(normalized);
  }
}

export function createStallSamplerService(options: StallSamplerServiceOptions = {}): StallSamplerService {
  return new StallSamplerService(options);
}
