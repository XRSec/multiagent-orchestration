/**
 * Purpose: Managed session slot inside SessionRunnerBroker holding handle, replay ring buffer, and subscribers.
 * Context: Keeps child-process turns and buffered events alive even when all daemon control sockets disconnect.
 * Exports/Usage: Export ManagedBrokerSession and BrokerSessionSubscriber.
 * Prerequisites: Node >= 22.18.0, ../contracts.ts, and ./protocol.ts.
 */
import type {
  ForkExternalSessionRequest,
  ForkExternalSessionResult,
  HarnessSessionHandle,
  ImageAttachment,
  NormalizedTurnEvent,
  SessionRuntimeConfigPatch,
  UserQuestionPolicy,
} from '../contracts.ts';
import {
  DEFAULT_REPLAY_BUFFER_CAPACITY,
  type BrokerEventFrame,
  type BrokerPermissionEvent,
  type BrokerSessionDescriptor,
  type BrokerSessionState,
  type BrokerStateFrame,
} from './protocol.ts';

export interface BrokerSessionSubscriber {
  readonly id: string;
  send(frame: BrokerEventFrame | BrokerStateFrame): void;
}

export interface ManagedBrokerSessionInit {
  handle: HarnessSessionHandle;
  cwd: string;
  replayCapacity?: number;
  userQuestionPolicy?: UserQuestionPolicy;
}

export class ManagedBrokerSession {
  readonly #handle: HarnessSessionHandle;
  readonly #cwd: string;
  readonly #replayCapacity: number;
  readonly #userQuestionPolicy: UserQuestionPolicy;
  readonly #buffer: NormalizedTurnEvent[] = [];
  readonly #pendingPermissions = new Map<string, BrokerPermissionEvent>();
  readonly #subscribers = new Map<string, BrokerSessionSubscriber>();
  readonly #unsubscribeHandle: () => void;
  #currentTurnEvents: NormalizedTurnEvent[] = [];
  #activeTurnId: string | null = null;
  #state: BrokerSessionState;
  #lastSeq = 0;
  #lastExternalSessionId?: string;
  #closed = false;

  constructor(init: ManagedBrokerSessionInit) {
    this.#handle = init.handle;
    this.#cwd = init.cwd;
    const cap = init.replayCapacity ?? DEFAULT_REPLAY_BUFFER_CAPACITY;
    this.#replayCapacity = Number.isInteger(cap) && cap > 0 ? cap : DEFAULT_REPLAY_BUFFER_CAPACITY;
    this.#userQuestionPolicy = init.userQuestionPolicy ?? init.handle.userQuestionPolicy ?? 'allow';
    const handleState = this.#handle.getState().state;
    this.#state = handleState === 'running' ? 'running' : handleState === 'closed' ? 'closed' : 'idle';
    this.#lastExternalSessionId = this.#handle.externalSessionId;
    this.#unsubscribeHandle = this.#handle.subscribe((ev) => this.#onHandleEvent(ev), { afterSeq: 0 });
  }

  get daemonSessionId(): string {
    return this.#handle.sessionId;
  }

  get isClosed(): boolean {
    return this.#closed || this.#state === 'closed';
  }

  get userQuestionPolicy(): UserQuestionPolicy {
    return this.#userQuestionPolicy;
  }

  getDescriptor(): BrokerSessionDescriptor {
    const extId = this.#handle.externalSessionId;
    const launchCommand = this.#handle.launchCommand;
    const forkCapabilities = this.#handle.forkCapabilities;
    const modelFallbackNotice = this.#handle.modelFallbackNotice;
    return {
      daemonSessionId: this.#handle.sessionId,
      ...(extId !== undefined ? { externalSessionId: extId } : {}),
      partnerId: this.#handle.partnerId,
      harness: this.#handle.harness,
      cwd: this.#cwd,
      state: this.#state,
      snapshot: this.#handle.snapshot,
      ...(launchCommand !== undefined ? { launchCommand } : {}),
      ...(forkCapabilities !== undefined ? { forkCapabilities } : {}),
      ...(modelFallbackNotice !== undefined ? { modelFallbackNotice } : {}),
      userQuestionPolicy: this.#userQuestionPolicy,
      lastSeq: this.#lastSeq,
      activeTurnId: this.#activeTurnId,
      pendingPermissions: [...this.#pendingPermissions.values()],
    };
  }

  getCurrentTurnEvents(): readonly NormalizedTurnEvent[] {
    return [...this.#currentTurnEvents];
  }

  getEventsAfter(afterSeq = 0): readonly NormalizedTurnEvent[] {
    return this.#buffer.filter((event) => event.seq > afterSeq);
  }

  attachSubscriber(subscriber: BrokerSessionSubscriber, afterSeq = 0): {
    descriptor: BrokerSessionDescriptor;
    currentTurnEvents: readonly NormalizedTurnEvent[];
    replayEvents: readonly NormalizedTurnEvent[];
  } {
    const descriptor = this.getDescriptor();
    const currentTurnEvents = this.getCurrentTurnEvents();
    const replayEvents = this.getEventsAfter(afterSeq).map((event) => ({ ...event, isReplay: true }));
    this.#subscribers.set(subscriber.id, subscriber);
    return { descriptor, currentTurnEvents, replayEvents };
  }

  removeSubscriber(subscriberId: string): void {
    this.#subscribers.delete(subscriberId);
  }

  sendPrompt(input: {
    turnId?: string;
    text: string;
    attachments?: readonly ImageAttachment[];
  }): Promise<{ turnId: string }> {
    return this.#handle.sendPrompt(input);
  }

  steer(input: {
    text: string;
    attachments?: readonly ImageAttachment[];
  }): ReturnType<HarnessSessionHandle['steer']> {
    return this.#handle.steer(input);
  }

  respondPermission(input: { requestId: string; optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string }): Promise<void> {
    return this.#handle.respondPermission(input);
  }

  updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    return this.#handle.updateSessionConfig(patch);
  }

  abort(): Promise<void> {
    return this.#handle.abort();
  }

  forkExternalSession(request: ForkExternalSessionRequest): Promise<ForkExternalSessionResult> {
    if (!this.#handle.forkExternalSession) {
      throw Object.assign(new Error(`Harness "${this.#handle.harness}" does not support external session fork`), {
        code: 'AGY_NATIVE_FORK_UNSUPPORTED',
      });
    }
    return this.#handle.forkExternalSession(request);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#state = 'closed';
    this.#activeTurnId = null;
    this.#pendingPermissions.clear();
    this.#unsubscribeHandle();
    this.#broadcastState();
    this.#subscribers.clear();
    await this.#handle.close();
  }

  #onHandleEvent(event: NormalizedTurnEvent): void {
    if (this.#closed) return;
    this.#lastSeq = Math.max(this.#lastSeq, event.seq);
    this.#buffer.push(event);
    if (this.#buffer.length > this.#replayCapacity) {
      this.#buffer.splice(0, this.#buffer.length - this.#replayCapacity);
    }
    const stateChanged = this.#updateTurnTracking(event);
    const frame: BrokerEventFrame = { kind: 'event', daemonSessionId: this.daemonSessionId, event };
    for (const subscriber of [...this.#subscribers.values()]) {
      subscriber.send(frame);
    }
    if (stateChanged || this.#handle.externalSessionId !== this.#lastExternalSessionId) {
      this.#lastExternalSessionId = this.#handle.externalSessionId;
      this.#broadcastState();
    }
  }

  #updateTurnTracking(event: NormalizedTurnEvent): boolean {
    const prevState = this.#state;
    if (event.kind === 'turn_started') {
      this.#activeTurnId = event.turnId;
      this.#currentTurnEvents = [event];
      this.#state = 'running';
    } else if (this.#activeTurnId && event.turnId === this.#activeTurnId) {
      this.#currentTurnEvents.push(event);
    }
    if (event.kind === 'permission_requested') {
      if (event.autoResolved !== true) this.#pendingPermissions.set(event.requestId, event);
    } else if (event.kind === 'permission_resolved') {
      this.#pendingPermissions.delete(event.requestId);
    } else if (event.kind === 'turn_completed' || event.kind === 'turn_error') {
      this.#activeTurnId = null;
      this.#state = 'idle';
    }
    return prevState !== this.#state;
  }

  #broadcastState(): void {
    const extId = this.#handle.externalSessionId;
    const frame: BrokerStateFrame = {
      kind: 'state',
      daemonSessionId: this.daemonSessionId,
      state: this.#state,
      ...(extId !== undefined ? { externalSessionId: extId } : {}),
    };
    for (const subscriber of [...this.#subscribers.values()]) {
      subscriber.send(frame);
    }
  }
}
