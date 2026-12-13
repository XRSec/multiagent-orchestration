/**
 * Purpose: Daemon-resident session supervisor and monotonic event replay log for decoupled UI clients.
 * Context: Holds active HarnessSessionHandle instances across UI disconnects/reloads and replays missed turn events.
 * Exports/Usage: Export SessionEventReplayLog and DaemonSessionSupervisor for daemon runtime orchestration.
 * Prerequisites: Depends only on ../contracts.ts (erasableSyntaxOnly & verbatimModuleSyntax compatible).
 */
import type {
  DaemonSessionStateSnapshot,
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PartnerRuntimeSnapshot,
} from '../contracts.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type NormalizedTurnEventInput = DistributiveOmit<NormalizedTurnEvent, 'seq'>;

export interface SessionEventSubscribeOptions {
  afterSeq?: number;
}

interface ManagedSessionRecord {
  handle: HarnessSessionHandle;
  driftDetected: boolean;
}

export class SessionEventReplayLog {
  readonly #maxBufferedEvents: number;
  #nextSeq = 1;
  readonly #buffer: NormalizedTurnEvent[] = [];
  readonly #listeners = new Set<(event: NormalizedTurnEvent) => void>();

  constructor(maxBufferedEvents = 5_000) {
    if (!Number.isInteger(maxBufferedEvents) || maxBufferedEvents < 1) {
      throw new RangeError(`maxBufferedEvents must be a positive integer, received ${maxBufferedEvents}`);
    }
    this.#maxBufferedEvents = maxBufferedEvents;
  }

  get latestSeq(): number {
    return this.#nextSeq - 1;
  }

  get bufferedCount(): number {
    return this.#buffer.length;
  }

  append(eventWithoutSeq: NormalizedTurnEventInput): NormalizedTurnEvent {
    const stamped = {
      ...eventWithoutSeq,
      seq: this.#nextSeq++,
    } as NormalizedTurnEvent;

    this.#buffer.push(stamped);
    if (this.#buffer.length > this.#maxBufferedEvents) {
      this.#buffer.splice(0, this.#buffer.length - this.#maxBufferedEvents);
    }

    for (const listener of [...this.#listeners]) {
      try {
        listener(stamped);
      } catch {
        // Isolate subscriber failures so UI disconnects never disrupt an active turn.
      }
    }

    return stamped;
  }

  subscribe(
    listener: (event: NormalizedTurnEvent) => void,
    options?: SessionEventSubscribeOptions,
  ): () => void {
    const afterSeq = options?.afterSeq ?? 0;

    for (const event of this.#buffer) {
      if (event.seq > afterSeq) {
        listener(event);
      }
    }

    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  clearListeners(): void {
    this.#listeners.clear();
  }
}

export class DaemonSessionSupervisor {
  readonly #sessions = new Map<string, ManagedSessionRecord>();

  async openManagedSession(
    adapter: HarnessAdapter,
    request: OpenPartnerSessionRequest,
  ): Promise<HarnessSessionHandle> {
    if (request.sessionId && this.#sessions.has(request.sessionId)) {
      throw new Error(`Session "${request.sessionId}" is already registered in DaemonSessionSupervisor`);
    }

    const handle = await adapter.openSession(request);
    if (this.#sessions.has(handle.sessionId)) {
      await handle.close().catch(() => {});
      throw new Error(`Adapter returned duplicate sessionId "${handle.sessionId}"`);
    }

    this.#sessions.set(handle.sessionId, {
      handle,
      driftDetected: false,
    });
    return handle;
  }

  getSession(sessionId: string): HarnessSessionHandle | undefined {
    return this.#sessions.get(sessionId)?.handle;
  }

  listSessionSnapshots(): DaemonSessionStateSnapshot[] {
    const snapshots: DaemonSessionStateSnapshot[] = [];
    for (const record of this.#sessions.values()) {
      const state = record.handle.getState();
      snapshots.push({
        ...state,
        driftDetected: state.driftDetected || record.driftDetected,
      });
    }
    return snapshots;
  }

  subscribeSession(
    sessionId: string,
    listener: (event: NormalizedTurnEvent) => void,
    options?: SessionEventSubscribeOptions,
  ): () => void {
    const record = this.#sessions.get(sessionId);
    if (!record) {
      throw new Error(`Unknown daemon session "${sessionId}"`);
    }
    return record.handle.subscribe(listener, options);
  }

  async respondPermission(
    sessionId: string,
    input: { requestId: string; optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string },
  ): Promise<void> {
    const record = this.#sessions.get(sessionId);
    if (!record) {
      throw new Error(`Unknown daemon session "${sessionId}"`);
    }
    return record.handle.respondPermission(input);
  }

  markDriftIfChanged(sessionId: string, latestSnapshot: PartnerRuntimeSnapshot): boolean {
    const record = this.#sessions.get(sessionId);
    if (!record) {
      return false;
    }

    const changed = latestSnapshot.runtimeEpochSha256 !== record.handle.snapshot.runtimeEpochSha256;
    record.driftDetected = changed;
    return changed;
  }

  async closeSession(sessionId: string): Promise<boolean> {
    const record = this.#sessions.get(sessionId);
    if (!record) {
      return false;
    }

    this.#sessions.delete(sessionId);
    await record.handle.close();
    return true;
  }

  async shutdownAll(): Promise<void> {
    const records = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(records.map((record) => record.handle.close()));
  }
}
