/**
 * Purpose: 1:1 zero-tool companion distiller service, serial FIFO queue, Three-Gate guards, and 80K self-rollover.
 * Context: Executes Beat 1 pre-turn <companion_brief> (2800ms fail-open) and Beat 2 async E-<seq> + digest patch distillation.
 * Exports/Usage: Export lifecycle constants, shouldDistillConversation, CompanionSessionQueue, CompanionDistillerService, appendCompanionBriefToUserPrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./message-trimmer.ts, ./perception-distiller.ts, ./companion-distiller-prompts.ts.
 */
import { threadScopeKey } from './thread-scope-helpers.ts';
import {
  buildBeat1Prompt,
  buildBeat2Prompt,
  formatBriefText,
  parseCompanionOutput,
  type ParsedCompanionOutput,
} from './companion-distiller-prompts.ts';
import { sanitizeBeat1ForActorIsolation, sanitizeBeat2PayloadForActorIsolation, type MessageActorAttribution } from './actor-isolation-guard.ts';
import type { Beat2DistilledItem } from './companion-multi-item.ts';
import type { CompanionSessionStore } from './companion-session-store.ts';
import { trimMessageForDistiller } from './message-trimmer.ts';
import { estimateTokenCount, shouldBypassL0Perception } from './perception-distiller.ts';
import type { AffairPatch, DigestPatch } from './types.ts';

export const DISTILL_PRE_TURN_TIMEOUT_MS = 2_800;
export const COMPANION_TOKEN_WATERMARK = 80_000;
export const EPOCH_SOFT_PREWARM_TOKENS = 120_000;
export const EPOCH_HARD_ROLLOVER_TOKENS = 160_000;
export const EPOCH_TAIL_VERBATIM_TURNS = 5;

const ALLOWED_SESSION_ROLE = 'primary';
const ALLOWED_DISTILL_MODE = 'auto';
const MAX_DIGEST_SEED_HINTS = 6;

export interface CompanionBriefResult {
  readonly briefText: string;
  readonly fact: string;
  readonly inferredIntent: string;
  readonly anchors: readonly string[];
  readonly normalized?: string;
  readonly corrections?: readonly string[];
  readonly timedOut: boolean;
  readonly source: 'companion' | 'fallback';
}

export interface CompanionSessionTurnInput {
  readonly conversationId: string;
  readonly companionSessionId: string | null;
  readonly prompt: string;
  readonly resetSession?: boolean;
  readonly timeoutMs?: number;
}

export interface CompanionSessionTurnOutput {
  readonly companionSessionId: string;
  readonly outputText: string;
  readonly estimatedTokens?: number;
}

export interface CompanionSessionRunner {
  runTurn(input: CompanionSessionTurnInput): Promise<CompanionSessionTurnOutput>;
}

export interface Beat1PreTurnInput {
  readonly threadId?: string | null;
  readonly conversationId: string;
  readonly actor?: MessageActorAttribution;
  readonly userText: string;
  readonly rawMessageId?: string | null;
  readonly sessionRole?: string;
  readonly distillMode?: 'auto' | 'off';
  readonly peerIndexHint?: string;
  readonly activeDigests?: readonly string[];
  readonly knownPartnerIds?: readonly string[];
  readonly mentions?: readonly string[];
  readonly timeoutMs?: number;
  readonly onLateResult?: (brief: CompanionBriefResult) => void | Promise<void>;
}

export interface Beat2DistilledPayload {
  readonly threadId?: string | null;
  readonly conversationId: string;
  readonly actorId: string;
  readonly rawMessageId?: string | null;
  readonly cwd?: string;
  readonly fact: string;
  readonly inferredIntent: string;
  readonly anchors: readonly string[];
  readonly normalized?: string;
  readonly corrections?: readonly string[];
  readonly userText?: string;
  readonly assistantReply?: string;
  readonly digestPatches?: readonly DigestPatch[];
  readonly items?: readonly Beat2DistilledItem[];
  readonly affairPatches?: readonly AffairPatch[];
  readonly toolFootprint?: string;
  readonly touchedFiles?: readonly string[];
  readonly source: 'companion' | 'fallback';
  readonly rotatedCompanionSession: boolean;
  readonly companionTokens: number;
}

export interface Beat2PostTurnInput {
  readonly threadId?: string | null;
  readonly conversationId: string;
  readonly actorId: string;
  readonly actor?: MessageActorAttribution;
  readonly content: string;
  readonly userText?: string;
  readonly assistantReply?: string;
  readonly rawMessageId?: string | null;
  readonly cwd?: string;
  readonly sessionRole?: string;
  readonly distillMode?: 'auto' | 'off';
  readonly toolFootprint?: string;
  readonly touchedFiles?: readonly string[];
  readonly activeDigests?: readonly string[];
  readonly activeAffairs?: readonly string[];
  readonly digestSeedHints?: readonly string[];
  readonly coalesceKey?: string;
  readonly onDistilled?: (payload: Beat2DistilledPayload) => void | Promise<void>;
}

export interface CompanionDistillerOptions {
  readonly runner: CompanionSessionRunner;
  readonly sessionStore?: CompanionSessionStore;
  readonly tokenWatermark?: number;
  readonly preTurnTimeoutMs?: number;
  readonly queue?: CompanionSessionQueue;
}

interface QueuedTask<T> {
  task: () => Promise<T>;
  readonly coalesceKey?: string;
  readonly resolvers: Array<(value: T) => void>;
  readonly rejecters: Array<(reason: unknown) => void>;
}

interface ConversationLane {
  running: boolean;
  readonly items: Array<QueuedTask<unknown>>;
  readonly idleWaiters: Array<() => void>;
}

interface CompanionConversationState {
  companionSessionId: string | null;
  cumulativeTokens: number;
  recentDigestHints: string[];
}

export function shouldDistillConversation(
  sessionRole: string | undefined,
  distillMode: 'auto' | 'off' | undefined,
): boolean {
  const effectiveRole = sessionRole ?? ALLOWED_SESSION_ROLE;
  const effectiveMode = distillMode ?? ALLOWED_DISTILL_MODE;
  return effectiveRole === ALLOWED_SESSION_ROLE && effectiveMode === ALLOWED_DISTILL_MODE;
}

export function appendCompanionBriefToUserPrompt(
  userText: string,
  brief: CompanionBriefResult | null | undefined,
): string {
  if (!brief || !brief.briefText.trim()) return userText;
  return `${userText}\n\n<companion_brief>\n${brief.briefText.trim()}\n</companion_brief>`;
}

export class CompanionSessionQueue {
  private readonly lanes = new Map<string, ConversationLane>();

  private getOrCreateLane(conversationId: string): ConversationLane {
    let lane = this.lanes.get(conversationId);
    if (!lane) {
      lane = { running: false, items: [], idleWaiters: [] };
      this.lanes.set(conversationId, lane);
    }
    return lane;
  }

  enqueue<T>(
    conversationId: string,
    task: () => Promise<T>,
    options?: { readonly coalesceKey?: string },
  ): Promise<T> {
    const lane = this.getOrCreateLane(conversationId);
    return new Promise<T>((resolve, reject) => {
      const tail = lane.items[lane.items.length - 1];
      if (options?.coalesceKey && tail && tail.coalesceKey === options.coalesceKey) {
        tail.task = task as () => Promise<unknown>;
        tail.resolvers.push(resolve as (value: unknown) => void);
        tail.rejecters.push(reject);
        return;
      }
      lane.items.push({
        task: task as () => Promise<unknown>,
        coalesceKey: options?.coalesceKey,
        resolvers: [resolve as (value: unknown) => void],
        rejecters: [reject],
      });
      if (!lane.running) void this.pumpLane(conversationId, lane);
    });
  }

  private async pumpLane(conversationId: string, lane: ConversationLane): Promise<void> {
    lane.running = true;
    try {
      while (lane.items.length > 0) {
        const next = lane.items.shift();
        if (!next) continue;
        await this.executeQueuedTask(next);
      }
    } finally {
      lane.running = false;
      this.notifyIdle(conversationId, lane);
    }
  }

  private async executeQueuedTask(item: QueuedTask<unknown>): Promise<void> {
    try {
      const result = await item.task();
      for (const resolve of item.resolvers) resolve(result);
    } catch (error) {
      for (const reject of item.rejecters) reject(error);
    }
  }

  private notifyIdle(conversationId: string, lane: ConversationLane): void {
    while (lane.idleWaiters.length > 0) {
      const wake = lane.idleWaiters.shift();
      wake?.();
    }
    if (lane.items.length === 0 && !lane.running) {
      this.lanes.delete(conversationId);
    }
  }

  drain(conversationId: string): Promise<void> {
    const lane = this.lanes.get(conversationId);
    if (!lane || (!lane.running && lane.items.length === 0)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      lane.idleWaiters.push(resolve);
    });
  }

  getPendingCount(conversationId: string): number {
    return this.lanes.get(conversationId)?.items.length ?? 0;
  }
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<{ timedOut: boolean; value?: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve({ timedOut: true });
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function buildBriefResult(parsed: ParsedCompanionOutput, timedOut: boolean): CompanionBriefResult {
  return {
    briefText: formatBriefText(parsed),
    fact: parsed.fact,
    inferredIntent: parsed.inferredIntent,
    anchors: parsed.anchors,
    ...(parsed.normalized ? { normalized: parsed.normalized } : {}),
    ...(parsed.corrections && parsed.corrections.length > 0 ? { corrections: parsed.corrections } : {}),
    timedOut,
    source: parsed.source,
  };
}

function pickBeat2OptionalPayload(
  input: Beat2PostTurnInput,
  parsed: ParsedCompanionOutput,
  trimmedUserText?: string,
): Partial<Beat2DistilledPayload> {
  const reply = input.assistantReply ?? input.content;
  const out: Record<string, unknown> = {};
  const optArrays: ReadonlyArray<[string, readonly unknown[] | undefined]> = [
    ['corrections', parsed.corrections],
    ['digestPatches', parsed.digestPatches],
    ['items', parsed.items],
    ['affairPatches', parsed.affairPatches],
    ['touchedFiles', input.touchedFiles],
  ];
  for (const [key, val] of optArrays) {
    if (val && val.length > 0) out[key] = val;
  }
  if (parsed.normalized) out.normalized = parsed.normalized;
  if (trimmedUserText) out.userText = trimmedUserText;
  if (reply) out.assistantReply = reply;
  return out as Partial<Beat2DistilledPayload>;
}

export class CompanionDistillerService {
  private readonly runner: CompanionSessionRunner;
  private readonly sessionStore?: CompanionSessionStore;
  private readonly tokenWatermark: number;
  private readonly preTurnTimeoutMs: number;
  private readonly queue: CompanionSessionQueue;
  private readonly states = new Map<string, CompanionConversationState>();

  constructor(options: CompanionDistillerOptions) {
    this.runner = options.runner;
    this.sessionStore = options.sessionStore;
    this.tokenWatermark = options.tokenWatermark ?? COMPANION_TOKEN_WATERMARK;
    this.preTurnTimeoutMs = options.preTurnTimeoutMs ?? DISTILL_PRE_TURN_TIMEOUT_MS;
    this.queue = options.queue ?? new CompanionSessionQueue();
  }

  private getState(conversationId: string): CompanionConversationState {
    let state = this.states.get(conversationId);
    if (!state) {
      const persisted = this.sessionStore?.get(conversationId);
      state = {
        companionSessionId: persisted?.daemonSessionId ?? null,
        cumulativeTokens: persisted?.cumulativeTokens ?? 0,
        recentDigestHints: [],
      };
      this.states.set(conversationId, state);
    }
    return state;
  }

  private persistState(conversationId: string, state: CompanionConversationState): void {
    if (!this.sessionStore || !state.companionSessionId) return;
    const existing = this.sessionStore.get(conversationId);
    this.sessionStore.upsert({
      conversationId,
      daemonSessionId: state.companionSessionId,
      externalSessionId: existing?.externalSessionId ?? null,
      harness: existing?.harness ?? 'claude-code',
      model: existing?.model ?? null,
      cumulativeTokens: state.cumulativeTokens,
      updatedAt: new Date().toISOString(),
    });
  }

  private recordDigestHint(state: CompanionConversationState, hint: string): void {
    const clean = hint.trim();
    if (!clean) return;
    state.recentDigestHints.push(clean);
    if (state.recentDigestHints.length > MAX_DIGEST_SEED_HINTS) {
      state.recentDigestHints.splice(0, state.recentDigestHints.length - MAX_DIGEST_SEED_HINTS);
    }
  }

  private async runCompanionTurn(
    conversationId: string,
    promptBuilder: (rolloverSeeds: readonly string[]) => string,
    timeoutMs?: number,
    extraSeeds?: readonly string[],
  ): Promise<{ output: CompanionSessionTurnOutput; rotated: boolean; totalTokens: number }> {
    const state = this.getState(conversationId);
    const shouldRotate = state.companionSessionId !== null && state.cumulativeTokens >= this.tokenWatermark;
    const seeds = shouldRotate ? [...(extraSeeds ?? []), ...state.recentDigestHints].slice(0, MAX_DIGEST_SEED_HINTS) : [];
    const prompt = promptBuilder(seeds);
    const output = await this.runner.runTurn({
      conversationId,
      companionSessionId: shouldRotate ? null : state.companionSessionId,
      prompt,
      resetSession: shouldRotate,
      timeoutMs,
    });
    const turnTokens = output.estimatedTokens ?? (estimateTokenCount(prompt) + estimateTokenCount(output.outputText));
    state.companionSessionId = output.companionSessionId;
    state.cumulativeTokens = shouldRotate ? turnTokens : state.cumulativeTokens + turnTokens;
    this.persistState(conversationId, state);
    return { output, rotated: shouldRotate, totalTokens: state.cumulativeTokens };
  }

  async runBeat1PreTurn(input: Beat1PreTurnInput): Promise<CompanionBriefResult | null> {
    if (!shouldDistillConversation(input.sessionRole, input.distillMode)) return null;
    const gate = shouldBypassL0Perception({
      text: input.userText,
      knownPartnerIds: input.knownPartnerIds,
      mentions: input.mentions,
    });
    if (gate.bypass) return null;

    const trimmed = trimMessageForDistiller(input.userText, input.rawMessageId);
    const timeoutMs = input.timeoutMs ?? this.preTurnTimeoutMs;
    const runnerTimeoutMs = input.onLateResult ? Math.max(timeoutMs * 10, 30_000) : timeoutMs;
    let timedOut = false;
    const job = this.queue.enqueue(input.conversationId, async () => {
      const res = await this.runCompanionTurn(
        threadScopeKey(input.conversationId, input.threadId),
        (seeds) => buildBeat1Prompt(trimmed.text, input.peerIndexHint, seeds, input.activeDigests, input.actor),
        runnerTimeoutMs,
      );
      const parsed = sanitizeBeat1ForActorIsolation(parseCompanionOutput(res.output.outputText, trimmed.text.slice(0, 120)), input.actor);
      const result = buildBriefResult(parsed, timedOut);
      if (timedOut && input.onLateResult) {
        try { await input.onLateResult(result); } catch { /* Non-fatal late-result callback error. */ }
      }
      return result;
    });
    try {
      const raced = await raceWithTimeout(job, timeoutMs, () => { timedOut = true; });
      if (raced.timedOut || !raced.value) {
        void job.catch(() => undefined);
        return null;
      }
      return raced.value;
    } catch {
      return null;
    }
  }

  enqueueBeat2PostTurn(input: Beat2PostTurnInput): Promise<Beat2DistilledPayload | null> {
    if (!shouldDistillConversation(input.sessionRole, input.distillMode)) {
      return Promise.resolve(null);
    }
    const rawReply = input.assistantReply ?? input.content;
    const trimmedReply = trimMessageForDistiller(rawReply, input.rawMessageId);
    const trimmedUser = input.userText ? trimMessageForDistiller(input.userText, input.rawMessageId).text : undefined;
    const fallbackFact = input.toolFootprint
      ? `${trimmedReply.text.slice(0, 140)} (${input.toolFootprint})`
      : trimmedReply.text.slice(0, 180);

    return this.queue.enqueue(
      input.conversationId,
      () => this.executeBeat2Job(input, trimmedReply.text, fallbackFact, trimmedUser),
      input.coalesceKey ? { coalesceKey: input.coalesceKey } : undefined,
    );
  }

  private async executeBeat2Job(
    input: Beat2PostTurnInput,
    trimmedReply: string,
    fallbackFact: string,
    trimmedUserText?: string,
  ): Promise<Beat2DistilledPayload> {
    const state = this.getState(threadScopeKey(input.conversationId, input.threadId));
    let parsed: ParsedCompanionOutput;
    let rotated = false;
    let totalTokens = state.cumulativeTokens;
    try {
      const res = await this.runCompanionTurn(
        threadScopeKey(input.conversationId, input.threadId),
        (seeds) => buildBeat2Prompt(input, trimmedReply, seeds, trimmedUserText, input.activeDigests, input.activeAffairs),
        undefined,
        input.digestSeedHints,
      );
      parsed = sanitizeBeat2PayloadForActorIsolation(parseCompanionOutput(res.output.outputText, fallbackFact), input.actor);
      rotated = res.rotated;
      totalTokens = res.totalTokens;
    } catch {
      parsed = { fact: fallbackFact, inferredIntent: '', anchors: [], source: 'fallback' };
    }
    this.recordDigestHint(state, `${input.actorId}: ${parsed.fact}`);
    const payload: Beat2DistilledPayload = {
      conversationId: input.conversationId, threadId: input.threadId,
      actorId: input.actorId,
      rawMessageId: input.rawMessageId,
      cwd: input.cwd,
      fact: parsed.fact,
      inferredIntent: parsed.inferredIntent,
      anchors: parsed.anchors,
      ...pickBeat2OptionalPayload(input, parsed, trimmedUserText),
      toolFootprint: input.toolFootprint,
      source: parsed.source,
      rotatedCompanionSession: rotated,
      companionTokens: totalTokens,
    };
    await input.onDistilled?.(payload);
    return payload;
  }

  drainConversation(conversationId: string): Promise<void> {
    return this.queue.drain(conversationId);
  }

  getConversationTokenEstimate(conversationId: string): number {
    return this.states.get(conversationId)?.cumulativeTokens
      ?? this.sessionStore?.get(conversationId)?.cumulativeTokens
      ?? 0;
  }

  getCompanionSessionId(conversationId: string): string | null {
    return this.states.get(conversationId)?.companionSessionId
      ?? this.sessionStore?.get(conversationId)?.daemonSessionId
      ?? null;
  }
}
