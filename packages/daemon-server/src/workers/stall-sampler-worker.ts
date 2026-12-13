/**
 * Purpose: Off-thread Node worker_threads event-loop stall watchdog using MessagePort heartbeat ping/ack.
 * Context: Spawned lazily by StallSamplerService to monitor main-thread responsiveness without blocking daemon work.
 * Exports/Usage: Export StallSampler* IPC types and attachStallSamplerWorker; runs automatically in worker threads.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly) with node:worker_threads.
 */
import { isMainThread, parentPort, type MessagePort } from 'node:worker_threads';

export interface StallSamplerWorkerInitMessage {
  readonly type: 'init';
  readonly port: MessagePort;
  readonly pollIntervalMs?: number;
  readonly stallThresholdMs?: number;
}

export type StallSamplerWorkerControlMessage =
  | StallSamplerWorkerInitMessage
  | { readonly type: 'stop' };

export interface StallSamplerPortPing {
  readonly type: 'ping';
  readonly seq: number;
  readonly sentAtMs: number;
}

export interface StallSamplerPortAck {
  readonly type: 'ack';
  readonly seq: number;
  readonly ackAtMs: number;
}

export interface StallSamplerPortStall {
  readonly type: 'stall';
  readonly phase: 'detected' | 'resolved';
  readonly pingSeq: number;
  readonly durationMs: number;
  readonly detectedAt: number;
  readonly sentAtMs: number;
}

export type StallSamplerPortMessage =
  | StallSamplerPortPing
  | StallSamplerPortAck
  | StallSamplerPortStall;

interface InFlightPing {
  readonly seq: number;
  readonly sentAtMs: number;
  reported: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_STALL_THRESHOLD_MS = 250;
const MIN_INTERVAL_MS = 5;

function clampPositiveMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(MIN_INTERVAL_MS, Math.round(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isAckMessage(value: unknown): value is StallSamplerPortAck {
  return isRecord(value) && value.type === 'ack' && typeof value.seq === 'number';
}

function isControlInit(value: unknown): value is StallSamplerWorkerInitMessage {
  return isRecord(value) && value.type === 'init' && isRecord(value.port);
}

export function attachStallSamplerWorker(controlPort: MessagePort): void {
  let heartbeatPort: MessagePort | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  let stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS;
  let nextSeq = 0;
  let inFlight: InFlightPing | null = null;

  const stopLoop = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    inFlight = null;
    if (heartbeatPort) {
      heartbeatPort.removeAllListeners();
      try {
        heartbeatPort.close();
      } catch {
        // Ignore already-closed port during shutdown.
      }
      heartbeatPort = null;
    }
  };

  const emitStall = (phase: 'detected' | 'resolved', ping: InFlightPing, durationMs: number, now: number): void => {
    heartbeatPort?.postMessage({
      type: 'stall',
      phase,
      pingSeq: ping.seq,
      durationMs,
      detectedAt: now,
      sentAtMs: ping.sentAtMs,
    } satisfies StallSamplerPortStall);
  };

  const sendPing = (now: number): void => {
    if (!heartbeatPort) return;
    nextSeq += 1;
    inFlight = { seq: nextSeq, sentAtMs: now, reported: false };
    heartbeatPort.postMessage({ type: 'ping', seq: nextSeq, sentAtMs: now } satisfies StallSamplerPortPing);
  };

  const onPollTick = (): void => {
    const now = Date.now();
    if (!inFlight) {
      sendPing(now);
      return;
    }
    const elapsedMs = now - inFlight.sentAtMs;
    if (elapsedMs >= stallThresholdMs && !inFlight.reported) {
      inFlight.reported = true;
      emitStall('detected', inFlight, elapsedMs, now);
    }
  };

  const onHeartbeatMessage = (raw: unknown): void => {
    if (!isAckMessage(raw) || !inFlight || raw.seq !== inFlight.seq) return;
    const now = Date.now();
    const durationMs = Math.max(0, now - inFlight.sentAtMs);
    if (inFlight.reported) {
      emitStall('resolved', inFlight, durationMs, now);
    } else if (durationMs >= stallThresholdMs) {
      emitStall('detected', inFlight, durationMs, now);
    }
    inFlight = null;
  };

  const onControlMessage = (raw: unknown): void => {
    if (isRecord(raw) && raw.type === 'stop') {
      stopLoop();
      controlPort.removeAllListeners();
      return;
    }
    if (!isControlInit(raw)) return;
    stopLoop();
    pollIntervalMs = clampPositiveMs(raw.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
    stallThresholdMs = clampPositiveMs(raw.stallThresholdMs, DEFAULT_STALL_THRESHOLD_MS);
    heartbeatPort = raw.port;
    heartbeatPort.on('message', onHeartbeatMessage);
    heartbeatPort.on('close', stopLoop);
    sendPing(Date.now());
    timer = setInterval(onPollTick, pollIntervalMs);
  };

  controlPort.on('message', onControlMessage);
}

if (!isMainThread && parentPort) {
  attachStallSamplerWorker(parentPort);
}
