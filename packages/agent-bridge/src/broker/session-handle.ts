/**
 * Purpose: Client-side HarnessSessionHandle proxy backed by a connected SessionRunnerBrokerClient.
 * Context: Preserves exact broker sequence numbers across daemon hot restarts and zero-loss replay attach.
 * Exports/Usage: Export BrokerSessionHandle and BrokerRpcCaller.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, and ./protocol.ts.
 */
import type {
  AgyForkCapabilities,
  AgyModelFallbackNotice,
  DaemonSessionStateSnapshot,
  ForkExternalSessionRequest,
  ForkExternalSessionResult,
  HarnessId,
  HarnessLaunchCommand,
  HarnessSessionHandle,
  ImageAttachment,
  NormalizedTurnEvent,
  PartnerRuntimeSnapshot,
  SessionRunState,
  SessionRuntimeConfigPatch,
  SteerFallbackReason,
  UserQuestionPolicy,
} from '../contracts.ts';
import {
  DEFAULT_REPLAY_BUFFER_CAPACITY,
  type BrokerSessionDescriptor,
  type BrokerSessionState,
} from './protocol.ts';

export interface BrokerRpcCaller {
  request<T>(method: string, params?: unknown): Promise<T>;
}

function mapBrokerState(state: BrokerSessionState): SessionRunState {
  if (state === 'running' || state === 'closed' || state === 'idle') return state;
  return 'idle';
}

export class BrokerSessionHandle implements HarnessSessionHandle {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly snapshot: PartnerRuntimeSnapshot;
  readonly #rpc: BrokerRpcCaller;
  readonly #maxBuffer: number;
  readonly #buffer: NormalizedTurnEvent[] = [];
  readonly #seenSeqs = new Set<number>();
  readonly #listeners = new Set<(event: NormalizedTurnEvent) => void>();
  #descriptor: BrokerSessionDescriptor;
  #updatedAt: string;

  constructor(
    rpc: BrokerRpcCaller,
    descriptor: BrokerSessionDescriptor,
    maxBuffer = DEFAULT_REPLAY_BUFFER_CAPACITY,
  ) {
    this.#rpc = rpc;
    this.#descriptor = descriptor;
    this.sessionId = descriptor.daemonSessionId;
    this.partnerId = descriptor.partnerId;
    this.harness = descriptor.harness;
    this.snapshot = descriptor.snapshot;
    this.#maxBuffer = maxBuffer;
    this.#updatedAt = new Date().toISOString();
  }

  get externalSessionId(): string | undefined {
    return this.#descriptor.externalSessionId;
  }

  get launchCommand(): HarnessLaunchCommand | undefined {
    return this.#descriptor.launchCommand;
  }

  get forkCapabilities(): AgyForkCapabilities | undefined {
    return this.#descriptor.forkCapabilities;
  }

  get modelFallbackNotice(): AgyModelFallbackNotice | undefined {
    return this.#descriptor.modelFallbackNotice;
  }

  get userQuestionPolicy(): UserQuestionPolicy | undefined {
    return this.#descriptor.userQuestionPolicy;
  }

  forkExternalSession(request: ForkExternalSessionRequest): Promise<ForkExternalSessionResult> {
    return this.#rpc.request<ForkExternalSessionResult>('session.fork', {
      daemonSessionId: this.sessionId,
      sourceExternalSessionId: request.sourceExternalSessionId,
      ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
      ...(request.forkAtMessageId !== undefined ? { forkAtMessageId: request.forkAtMessageId } : {}),
    });
  }

  getState(): DaemonSessionStateSnapshot {
    const activeTurnId = this.#descriptor.activeTurnId ?? undefined;
    return {
      sessionId: this.sessionId,
      partnerId: this.partnerId,
      harness: this.harness,
      cwd: this.#descriptor.cwd,
      state: mapBrokerState(this.#descriptor.state),
      ...(activeTurnId !== undefined ? { activeTurnId } : {}),
      latestSeq: this.#descriptor.lastSeq,
      runtimeEpochSha256: this.snapshot.runtimeEpochSha256,
      driftDetected: false,
      updatedAt: this.#updatedAt,
    };
  }

  applyDescriptor(descriptor: BrokerSessionDescriptor): void {
    const latestSeq = Math.max(this.#descriptor.lastSeq, descriptor.lastSeq);
    this.#descriptor = { ...descriptor, lastSeq: latestSeq };
    this.#updatedAt = new Date().toISOString();
  }

  pushEvent(event: NormalizedTurnEvent): void {
    if (this.#seenSeqs.has(event.seq)) return;
    this.#seenSeqs.add(event.seq);
    this.#buffer.push(event);
    if (this.#buffer.length > this.#maxBuffer) {
      const removed = this.#buffer.splice(0, this.#buffer.length - this.#maxBuffer);
      for (const old of removed) this.#seenSeqs.delete(old.seq);
    }
    this.#syncStateFromEvent(event);
    for (const listener of [...this.#listeners]) {
      try { listener(event); } catch { /* Isolate subscriber failures. */ }
    }
  }

  applyStateUpdate(state: BrokerSessionState, externalSessionId?: string): void {
    this.#descriptor = {
      ...this.#descriptor,
      state,
      ...(externalSessionId !== undefined ? { externalSessionId } : {}),
    };
    this.#updatedAt = new Date().toISOString();
  }

  clearLocalListeners(): void {
    this.#listeners.clear();
  }

  sendPrompt(input: {
    turnId?: string;
    text: string;
    attachments?: readonly ImageAttachment[];
  }): Promise<{ turnId: string }> {
    return this.#rpc.request<{ turnId: string }>('session.sendPrompt', {
      daemonSessionId: this.sessionId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    });
  }

  steer(input: {
    text: string;
    attachments?: readonly ImageAttachment[];
  }): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    return this.#rpc.request('session.steer', {
      daemonSessionId: this.sessionId,
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    });
  }

  respondPermission(input: { requestId: string; optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string }): Promise<void> {
    return this.#rpc.request('session.respondPermission', {
      daemonSessionId: this.sessionId,
      ...input,
    });
  }

  updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    return this.#rpc.request('session.configure', {
      daemonSessionId: this.sessionId,
      patch,
    });
  }

  abort(): Promise<void> {
    return this.#rpc.request('session.abort', { daemonSessionId: this.sessionId });
  }

  async close(): Promise<void> {
    await this.#rpc.request('session.close', { daemonSessionId: this.sessionId });
    this.#descriptor = { ...this.#descriptor, state: 'closed', activeTurnId: null };
    this.#listeners.clear();
  }

  subscribe(listener: (event: NormalizedTurnEvent) => void, options?: { afterSeq?: number }): () => void {
    const afterSeq = options?.afterSeq ?? 0;
    for (const event of this.#buffer) {
      if (event.seq > afterSeq) listener(event);
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #syncStateFromEvent(event: NormalizedTurnEvent): void {
    const lastSeq = Math.max(this.#descriptor.lastSeq, event.seq);
    let state = this.#descriptor.state;
    let activeTurnId = this.#descriptor.activeTurnId;
    let modelFallbackNotice = this.#descriptor.modelFallbackNotice;
    if (event.kind === 'turn_started') {
      state = 'running';
      activeTurnId = event.turnId;
    } else if (event.kind === 'turn_completed' || event.kind === 'turn_error') {
      state = 'idle';
      activeTurnId = null;
      if (event.kind === 'turn_completed' && event.modelFallbackNotice) {
        modelFallbackNotice = event.modelFallbackNotice;
      }
    }
    this.#descriptor = {
      ...this.#descriptor,
      lastSeq,
      state,
      activeTurnId,
      ...(modelFallbackNotice !== undefined ? { modelFallbackNotice } : {}),
    };
    this.#updatedAt = event.timestamp;
  }
}
