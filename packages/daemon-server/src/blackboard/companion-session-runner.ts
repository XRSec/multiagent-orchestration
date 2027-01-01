/**
 * Purpose: Broker-backed 1:1 zero-tool CompanionSessionRunner using custom-partner mode and defaultCompanionModel/defaultAuxModel.
 * Context: Bridges CompanionDistillerService to SessionRunnerBrokerClient with idle release, prompt-hash rotation, and resume continuity.
 * Exports/Usage: Export BrokerCompanionSessionRunner, computeCompanionPromptHash, and idle/options types from './companion-session-runner.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../orchestrator/managed-harness-helpers.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { type SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  HarnessId, HarnessLaunchCommand, HarnessSessionHandle,
  NormalizedTurnEvent, TurnUsageMetrics,
} from '@multiagent/agent-bridge/contracts';
import type { DaemonStopOptions, ModelsCatalogResponse, SmartRouteRecord, WorkbenchSettings } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { createEngineRouteSourceAvailabilityChecker, resolveHarnessForModel } from '../engines/model-harness-router.ts';
import { resolveManagedHarnessModelAndEnv, type ResolvedManagedHarnessModel } from '../orchestrator/managed-harness-helpers.ts';
import { prepareCompanionOpenRequest } from './agy-distiller-materializer.ts';
import type { CompanionSessionRunner, CompanionSessionTurnInput, CompanionSessionTurnOutput } from './companion-distiller.ts';
import { COMPANION_SYSTEM_PROMPT } from './companion-distiller-prompts.ts';
import type { CompanionSessionRecord, CompanionSessionStore } from './companion-session-store.ts';
import { estimateTokenCount } from './perception-distiller.ts';
import { matchesCompanionScopeKey } from './thread-scope-helpers.ts';

const DEFAULT_LRU_MIN_IDLE_MS = 5 * 60_000;
const PROMPT_HASH_RE = /^[0-9a-f]{16}$/;

export interface BrokerCompanionSessionRunnerOptions {
  readonly getBrokerClient: () => Promise<SessionRunnerBrokerClient>;
  readonly workspaceRoot: string;
  readonly stateDir?: string;
  readonly engineService?: EngineService;
  readonly getSettings?: () => WorkbenchSettings;
  readonly getSmartRoutes?: () => SmartRouteRecord[];
  readonly getCachedCatalog?: () => ModelsCatalogResponse | undefined;
  readonly sessionStore?: CompanionSessionStore;
  readonly getConversationTitle?: (conversationId: string) => string | undefined;
  readonly defaultHarness?: HarnessId;
  readonly systemPrompt?: string;
  readonly now?: () => number;
}

export interface CompanionIdleCandidate {
  readonly conversationId: string;
  readonly daemonSessionId: string;
  readonly externalSessionId: string | null;
  readonly lastActivityAt: number;
  readonly idleMs: number;
}

export interface ReapIdleCompanionOptions {
  readonly maxIdleMs?: number;
  readonly maxResident?: number;
  readonly lruMinIdleMs?: number;
  readonly nowMs?: number;
}

interface LiveCompanionHandle {
  handle: HarnessSessionHandle;
  daemonSessionId: string;
  externalSessionId: string | null;
  harness: HarnessId;
  model: string | null;
  agyAccountId?: string;
  launchCommand?: HarnessLaunchCommand;
  lastReportedContextTokens: number;
  lastActivityAt: number;
  inFlight: number;
  promptHash: string;
}

export function computeCompanionPromptHash(prompt = COMPANION_SYSTEM_PROMPT): string {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 16);
}

function extractPromptHashFromLaunchCommand(launchCommand?: HarnessLaunchCommand | null): string | undefined {
  const args = launchCommand?.args;
  if (!args) return undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--system-prompt' && typeof args[i + 1] === 'string') return computeCompanionPromptHash(args[i + 1]);
    if (arg.startsWith('--system-prompt=')) return computeCompanionPromptHash(arg.slice('--system-prompt='.length));
  }
  return undefined;
}

function computeTurnTokenDelta(usage: TurnUsageMetrics | undefined, live: LiveCompanionHandle, prompt: string, outputText: string): number {
  if (usage) {
    const ioSum = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    if ((typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number') && ioSum > 0) return ioSum;
    if (typeof usage.totalContextTokens === 'number' && usage.totalContextTokens >= 0) {
      const delta = Math.max(0, usage.totalContextTokens - live.lastReportedContextTokens);
      live.lastReportedContextTokens = Math.max(live.lastReportedContextTokens, usage.totalContextTokens);
      return delta;
    }
  }
  return estimateTokenCount(prompt) + estimateTokenCount(outputText);
}

function isStoredSpecMismatch(
  stored: CompanionSessionRecord,
  resolved: ResolvedManagedHarnessModel,
  currentPromptHash: string,
  knownPromptHashes: ReadonlyMap<string, string>,
): boolean {
  if (stored.harness !== resolved.harness) return true;
  if (stored.model !== null && stored.model !== resolved.resolvedModel) return true;
  const cmdHash = extractPromptHashFromLaunchCommand(stored.launchCommand);
  if (cmdHash && cmdHash !== currentPromptHash) return true;
  const known = knownPromptHashes.get(stored.daemonSessionId)
    ?? (stored.externalSessionId ? knownPromptHashes.get(stored.externalSessionId) : undefined);
  return Boolean(known && known !== currentPromptHash);
}

export class BrokerCompanionSessionRunner implements CompanionSessionRunner {
  readonly #opts: BrokerCompanionSessionRunnerOptions;
  readonly #liveHandles = new Map<string, LiveCompanionHandle>();
  readonly #knownPromptHashes = new Map<string, string>();
  readonly #knownAgyAccountIds = new Map<string, string>();
  readonly #activeTurnAborters = new Map<string, Set<() => void>>();
  readonly #stateDir: string;
  readonly #systemPrompt: string;
  readonly #now: () => number;

  constructor(options: BrokerCompanionSessionRunnerOptions) {
    this.#opts = options;
    this.#stateDir = options.stateDir?.trim() || path.join(options.workspaceRoot, '.mbot');
    this.#systemPrompt = options.systemPrompt ?? COMPANION_SYSTEM_PROMPT;
    this.#now = options.now ?? (() => performance.now());
  }

  async runTurn(input: CompanionSessionTurnInput): Promise<CompanionSessionTurnOutput> {
    const resolved = this.#resolveModelConfig();
    const live = await this.#acquireHandleForTurn(input, resolved);
    try {
      const { outputText, turnTokens } = await this.#executePromptTurn(input.conversationId, live, input.prompt, input.timeoutMs);
      const extId = live.handle.externalSessionId ?? live.externalSessionId;
      live.externalSessionId = extId;
      if (extId) this.#knownPromptHashes.set(extId, live.promptHash);
      this.#persistLiveRecord(input.conversationId, live, turnTokens);
      return { companionSessionId: live.daemonSessionId, outputText, estimatedTokens: turnTokens };
    } finally {
      live.inFlight = Math.max(0, live.inFlight - 1);
      live.lastActivityAt = this.#now();
    }
  }

  listLiveDaemonSessionIds(): string[] {
    const ids: string[] = [];
    for (const live of this.#liveHandles.values()) {
      if (live.handle.getState().state !== 'closed') ids.push(live.daemonSessionId);
    }
    return ids;
  }

  listIdleCandidates(nowMs = this.#now()): CompanionIdleCandidate[] {
    const candidates: CompanionIdleCandidate[] = [];
    for (const [conversationId, live] of this.#liveHandles.entries()) {
      const state = live.handle.getState().state;
      if (state === 'closed') {
        if (live.inFlight === 0) this.#liveHandles.delete(conversationId);
        continue;
      }
      if (live.inFlight > 0 || state !== 'idle') continue;
      candidates.push({
        conversationId,
        daemonSessionId: live.daemonSessionId,
        externalSessionId: live.handle.externalSessionId ?? live.externalSessionId,
        lastActivityAt: live.lastActivityAt,
        idleMs: Math.max(0, nowMs - live.lastActivityAt),
      });
    }
    return candidates;
  }

  async closeIdleSession(conversationId: string, expectedLastActivityAt?: number): Promise<boolean> {
    const live = this.#liveHandles.get(conversationId);
    if (!live || live.inFlight > 0 || live.handle.getState().state !== 'idle') return false;
    if (expectedLastActivityAt !== undefined && live.lastActivityAt !== expectedLastActivityAt) return false;
    this.#liveHandles.delete(conversationId);
    await live.handle.close().catch(() => undefined);
    return true;
  }

  async reapIdleSessions(options?: ReapIdleCompanionOptions): Promise<string[]> {
    const nowMs = options?.nowMs ?? this.#now();
    const reclaimed: string[] = [];
    if (options?.maxIdleMs !== undefined && options.maxIdleMs > 0) {
      for (const cand of this.listIdleCandidates(nowMs)) {
        if (cand.idleMs < options.maxIdleMs) continue;
        if (await this.closeIdleSession(cand.conversationId, cand.lastActivityAt)) {
          reclaimed.push(cand.conversationId);
        }
      }
    }
    if (options?.maxResident !== undefined && options.maxResident > 0) {
      const remaining = this.listIdleCandidates(nowMs);
      if (remaining.length > options.maxResident) {
        const minIdleMs = options.lruMinIdleMs ?? DEFAULT_LRU_MIN_IDLE_MS;
        const sorted = [...remaining].sort((a, b) => b.idleMs - a.idleMs || a.lastActivityAt - b.lastActivityAt);
        let toEvict = remaining.length - options.maxResident;
        for (const cand of sorted) {
          if (toEvict <= 0 || cand.idleMs < minIdleMs) continue;
          if (await this.closeIdleSession(cand.conversationId, cand.lastActivityAt)) {
            reclaimed.push(cand.conversationId);
            toEvict -= 1;
          }
        }
      }
    }
    return reclaimed;
  }

  async closeConversationSessions(conversationId: string): Promise<void> {
    const entries: LiveCompanionHandle[] = [];
    for (const [key, live] of [...this.#liveHandles.entries()]) {
      if (!matchesCompanionScopeKey(key, conversationId)) continue;
      this.#liveHandles.delete(key);
      entries.push(live);
    }
    for (const [key, aborters] of [...this.#activeTurnAborters.entries()]) {
      if (!matchesCompanionScopeKey(key, conversationId)) continue;
      this.#activeTurnAborters.delete(key);
      for (const abortFn of [...aborters]) abortFn();
    }
    for (const key of [...this.#knownAgyAccountIds.keys()]) {
      if (matchesCompanionScopeKey(key, conversationId)) this.#knownAgyAccountIds.delete(key);
    }
    await Promise.allSettled(entries.map((entry) => entry.handle.close().catch(() => undefined)));
  }

  async closeAll(options?: DaemonStopOptions): Promise<void> {
    const closeSessions = Boolean(options?.killSessions || options?.shutdownSessions);
    const entries = [...this.#liveHandles.values()];
    this.#liveHandles.clear();
    if (!closeSessions) return;
    await Promise.allSettled(entries.map((entry) => entry.handle.close().catch(() => undefined)));
  }

  #resolveModelConfig(): ResolvedManagedHarnessModel {
    const settings = this.#opts.getSettings?.();
    const smartRoutes = this.#opts.getSmartRoutes?.() ?? [];
    const cachedCatalog = this.#opts.getCachedCatalog?.();
    const requestedModel =
      settings?.defaultCompanionModel?.trim() || settings?.defaultAuxModel?.trim() || undefined;
    const defaultHarness = this.#opts.defaultHarness ?? 'claude-code';
    const targetHarness = resolveHarnessForModel(
      requestedModel, defaultHarness, cachedCatalog?.models, defaultHarness, smartRoutes,
      createEngineRouteSourceAvailabilityChecker(this.#opts.engineService),
    );
    return resolveManagedHarnessModelAndEnv({
      harness: targetHarness, model: requestedModel, settings, smartRoutes,
      engineService: this.#opts.engineService, cachedCatalog,
    });
  }

  async #acquireHandleForTurn(
    input: CompanionSessionTurnInput,
    resolved: ResolvedManagedHarnessModel,
  ): Promise<LiveCompanionHandle> {
    const promptHash = computeCompanionPromptHash(this.#systemPrompt);
    const existingLive = this.#liveHandles.get(input.conversationId);
    if (!input.resetSession && existingLive && this.#isLiveHandleValid(existingLive, resolved, promptHash)) {
      existingLive.inFlight += 1;
      existingLive.lastActivityAt = this.#now();
      return existingLive;
    }
    const preferredAgyAccountId = input.resetSession
      ? undefined
      : (existingLive?.agyAccountId ?? this.#knownAgyAccountIds.get(input.conversationId));
    if (existingLive) {
      this.#liveHandles.delete(input.conversationId);
      await existingLive.handle.close().catch(() => undefined);
    }
    if (input.resetSession) {
      this.#opts.sessionStore?.delete(input.conversationId);
      this.#knownAgyAccountIds.delete(input.conversationId);
      return this.#openAndMarkInFlight(input.conversationId, resolved, promptHash);
    }
    const stored = this.#opts.sessionStore?.get(input.conversationId);
    if (!stored) return this.#openAndMarkInFlight(input.conversationId, resolved, promptHash, undefined, preferredAgyAccountId);
    if (isStoredSpecMismatch(stored, resolved, promptHash, this.#knownPromptHashes)) {
      await this.#closeBrokerSessionById(stored.daemonSessionId);
      this.#opts.sessionStore?.delete(input.conversationId);
      this.#knownAgyAccountIds.delete(input.conversationId);
      return this.#openAndMarkInFlight(input.conversationId, resolved, promptHash);
    }
    return this.#reattachOrResumeStored(input.conversationId, stored, resolved, promptHash, preferredAgyAccountId);
  }

  #isLiveHandleValid(live: LiveCompanionHandle, resolved: ResolvedManagedHarnessModel, promptHash: string): boolean {
    return (
      live.handle.getState().state !== 'closed' &&
      live.harness === resolved.harness &&
      live.model === resolved.resolvedModel &&
      live.promptHash === promptHash
    );
  }

  async #reattachOrResumeStored(
    conversationId: string,
    stored: CompanionSessionRecord,
    resolved: ResolvedManagedHarnessModel,
    promptHash: string,
    preferredAgyAccountId?: string,
  ): Promise<LiveCompanionHandle> {
    const reattached = await this.#tryReattach(
      stored.daemonSessionId, stored.externalSessionId, stored.model, promptHash, preferredAgyAccountId,
    );
    if (reattached) {
      if (reattached.promptHash !== promptHash || reattached.harness !== resolved.harness || reattached.model !== resolved.resolvedModel) {
        await reattached.handle.close().catch(() => undefined);
        this.#opts.sessionStore?.delete(conversationId);
        this.#knownAgyAccountIds.delete(conversationId);
        return this.#openAndMarkInFlight(conversationId, resolved, promptHash);
      }
      reattached.inFlight += 1;
      reattached.lastActivityAt = this.#now();
      this.#liveHandles.set(conversationId, reattached);
      if (reattached.launchCommand && !stored.launchCommand) this.#persistLiveRecord(conversationId, reattached, 0);
      return reattached;
    }
    return this.#openAndMarkInFlight(conversationId, resolved, promptHash, stored.externalSessionId ?? undefined, preferredAgyAccountId);
  }

  async #openAndMarkInFlight(
    conversationId: string,
    resolved: ResolvedManagedHarnessModel,
    promptHash: string,
    resumeExternalSessionId?: string,
    preferredAgyAccountId?: string,
  ): Promise<LiveCompanionHandle> {
    const live = await this.#openNewSession(conversationId, resolved, promptHash, resumeExternalSessionId, preferredAgyAccountId);
    live.inFlight = 1;
    live.lastActivityAt = this.#now();
    return live;
  }

  async #closeBrokerSessionById(daemonSessionId: string): Promise<void> {
    try {
      const client = await this.#opts.getBrokerClient();
      await client.request('session.close', { daemonSessionId }).catch(() => undefined);
    } catch {
      // Best-effort cleanup when closing rotated broker session.
    }
  }

  async #tryReattach(
    daemonSessionId: string,
    externalSessionId: string | null,
    model: string | null,
    fallbackPromptHash: string,
    agyAccountId?: string,
  ): Promise<LiveCompanionHandle | null> {
    try {
      const brokerClient = await this.#opts.getBrokerClient();
      const attached = await brokerClient.attachSession(daemonSessionId, { afterSeq: 0 });
      if (attached.descriptor.state === 'closed') {
        await attached.handle.close().catch(() => undefined);
        return null;
      }
      const launchCommand = attached.descriptor.launchCommand ?? attached.handle.launchCommand;
      const snapSha = attached.descriptor.snapshot.soulSha256;
      const promptHash = extractPromptHashFromLaunchCommand(launchCommand)
        ?? (PROMPT_HASH_RE.test(snapSha) ? snapSha : fallbackPromptHash);
      return {
        handle: attached.handle, daemonSessionId,
        externalSessionId: attached.descriptor.externalSessionId ?? externalSessionId,
        harness: attached.descriptor.harness, model,
        ...(agyAccountId ? { agyAccountId } : {}),
        ...(launchCommand ? { launchCommand } : {}),
        lastReportedContextTokens: 0, lastActivityAt: this.#now(), inFlight: 0, promptHash,
      };
    } catch {
      return null;
    }
  }

  async #openNewSession(
    conversationId: string,
    resolved: ResolvedManagedHarnessModel,
    promptHash: string,
    resumeExternalSessionId?: string,
    preferredAgyAccountId?: string,
  ): Promise<LiveCompanionHandle> {
    try {
      return await this.#openBrokerSession(conversationId, resolved, promptHash, resumeExternalSessionId, preferredAgyAccountId);
    } catch (err) {
      if (!resumeExternalSessionId) throw err;
      this.#opts.sessionStore?.delete(conversationId);
      this.#knownAgyAccountIds.delete(conversationId);
      return await this.#openBrokerSession(conversationId, resolved, promptHash, undefined, undefined);
    }
  }

  async #openBrokerSession(
    conversationId: string,
    resolved: ResolvedManagedHarnessModel,
    promptHash: string,
    resumeExternalSessionId?: string,
    preferredAgyAccountId?: string,
  ): Promise<LiveCompanionHandle> {
    const brokerClient = await this.#opts.getBrokerClient();
    const daemonSessionId = randomUUID();
    const { request, agyAccountId } = prepareCompanionOpenRequest({
      daemonSessionId,
      conversationId,
      workspaceRoot: this.#opts.workspaceRoot,
      stateDir: this.#stateDir,
      systemPrompt: this.#systemPrompt,
      promptHash,
      resolved,
      engineService: this.#opts.engineService,
      preferredAgyAccountId,
      resumeExternalSessionId,
      getConversationTitle: this.#opts.getConversationTitle,
    });
    const handle = await brokerClient.openSession(request);
    const live: LiveCompanionHandle = {
      handle, daemonSessionId: handle.sessionId,
      externalSessionId: handle.externalSessionId ?? resumeExternalSessionId ?? null,
      harness: resolved.harness, model: resolved.resolvedModel,
      ...(agyAccountId ? { agyAccountId } : {}),
      ...(handle.launchCommand ? { launchCommand: handle.launchCommand } : {}),
      lastReportedContextTokens: 0, lastActivityAt: this.#now(), inFlight: 0, promptHash,
    };
    this.#knownPromptHashes.set(live.daemonSessionId, promptHash);
    if (live.externalSessionId) this.#knownPromptHashes.set(live.externalSessionId, promptHash);
    if (agyAccountId) this.#knownAgyAccountIds.set(conversationId, agyAccountId);
    else this.#knownAgyAccountIds.delete(conversationId);
    this.#liveHandles.set(conversationId, live);
    this.#persistLiveRecord(conversationId, live, 0);
    return live;
  }

  #persistLiveRecord(conversationId: string, live: LiveCompanionHandle, deltaTokens: number): void {
    if (!this.#opts.sessionStore) return;
    const prev = this.#opts.sessionStore.get(conversationId);
    const sameSession = Boolean(
      prev && (prev.daemonSessionId === live.daemonSessionId || (Boolean(live.externalSessionId) && prev.externalSessionId === live.externalSessionId)),
    );
    const launchCommand = live.launchCommand ?? live.handle.launchCommand ?? (sameSession ? prev?.launchCommand : undefined);
    this.#opts.sessionStore.upsert({
      conversationId, daemonSessionId: live.daemonSessionId,
      externalSessionId: live.externalSessionId ?? (sameSession ? prev!.externalSessionId : null),
      harness: live.harness, model: live.model,
      cumulativeTokens: sameSession ? prev!.cumulativeTokens + deltaTokens : deltaTokens,
      ...(launchCommand ? { launchCommand } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  #executePromptTurn(
    scopeKey: string,
    live: LiveCompanionHandle,
    prompt: string,
    timeoutMs?: number,
  ): Promise<{ outputText: string; turnTokens: number }> {
    return new Promise((resolve, reject) => {
      let textBuffer = '';
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe = () => {};
      const onAborted = () => finish(new Error('Companion session closed'));
      const bucket = this.#activeTurnAborters.get(scopeKey) ?? new Set<() => void>();
      bucket.add(onAborted);
      this.#activeTurnAborters.set(scopeKey, bucket);
      const finish = (err?: Error, result?: { outputText: string; turnTokens: number }) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        bucket.delete(onAborted);
        if (bucket.size === 0) this.#activeTurnAborters.delete(scopeKey);
        unsubscribe();
        if (err) reject(err);
        else resolve(result!);
      };
      const afterSeq = live.handle.getState().latestSeq;
      unsubscribe = live.handle.subscribe((event: NormalizedTurnEvent) => {
        if (event.kind === 'text_delta') textBuffer += event.delta;
        else if (event.kind === 'turn_completed') finish(undefined, { outputText: textBuffer, turnTokens: computeTurnTokenDelta(event.usage, live, prompt, textBuffer) });
        else if (event.kind === 'turn_error') finish(new Error(event.message || `Companion turn failed: ${event.code}`));
      }, { afterSeq });
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => finish(new Error(`Companion turn timed out after ${timeoutMs}ms`)), timeoutMs);
      }
      void live.handle.sendPrompt({ text: prompt }).catch((err: unknown) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }
}
