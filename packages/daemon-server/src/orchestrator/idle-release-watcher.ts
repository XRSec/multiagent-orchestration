/**
 * Purpose: Tiered idle session process reaper, unified LRU resident capper, and orphaned Broker session sweeper.
 * Context: Hot-reads WorkbenchSettings.idleRelease every 60s and safely closes idle CLI processes while preserving SQLite resume IDs.
 * Exports/Usage: Export IdleReleaseWatcher and related option/summary types from './idle-release-watcher.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, and ../scheduler/cron-matcher.ts.
 */
import { performance } from 'node:perf_hooks';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { CompanionIdleCandidate } from '../blackboard/companion-session-runner.ts';
import type {
  ConversationRecord,
  IdleReleaseSettings,
  ManagedHarnessRunRecord,
  PermissionTicketRecord,
  RoutineRecord,
  WorkbenchSettings,
} from '../contracts.ts';
import { computeNextCronDate } from '../scheduler/cron-matcher.ts';
import type { PrimaryIdleCandidate } from './scope-session-lifecycle.ts';

export const DEFAULT_IDLE_SCAN_INTERVAL_MS = 60_000;
export const NON_RESUMABLE_MIN_IDLE_MS = 30 * 60_000;
export const LRU_MIN_IDLE_MS = 5 * 60_000;
export const MAX_LRU_EVICTIONS_PER_SWEEP = 4;
const FREQUENT_ROUTINE_MAX_INTERVAL_MS = 60 * 60_000;

export interface IdleReleaseReclaimedItem {
  readonly kind: 'primary' | 'companion' | 'orphan_broker';
  readonly id: string;
  readonly reason: string;
  readonly idleMs: number;
}

export interface IdleReleaseSweepSummary {
  readonly skipped: boolean;
  readonly scannedAtMs: number;
  readonly reclaimedPrimary: readonly string[];
  readonly reclaimedCompanion: readonly string[];
  readonly reclaimedOrphanBroker: readonly string[];
  readonly items: readonly IdleReleaseReclaimedItem[];
}

export interface IdleReleaseWatcherDeps {
  readonly getSettings: () => WorkbenchSettings;
  readonly listPrimaryCandidates: (nowMs: number) => readonly PrimaryIdleCandidate[];
  readonly closePrimarySession: (scopeKey: string, expectedTurnGeneration: number) => Promise<boolean>;
  readonly listLivePrimaryDaemonIds: () => readonly string[];
  readonly listCompanionCandidates?: (nowMs: number) => readonly CompanionIdleCandidate[];
  readonly closeCompanionSession?: (conversationId: string, expectedLastActivityAt: number) => Promise<boolean>;
  readonly listLiveCompanionDaemonIds?: () => readonly string[];
  readonly getQueuedMessageCount: (scopeKey: string) => number;
  readonly listPendingPermissions: (conversationId: string) => readonly PermissionTicketRecord[];
  readonly listManagedHarnesses: (conversationId?: string) => readonly ManagedHarnessRunRecord[];
  readonly listRunningManagedHarnesses?: (conversationId?: string) => readonly ManagedHarnessRunRecord[];
  readonly listRoutines: () => readonly RoutineRecord[];
  readonly getConversation: (conversationId: string) => ConversationRecord | undefined;
  readonly getBrokerClientIfConnected?: () => SessionRunnerBrokerClient | undefined;
  readonly hasKnownScopeDaemonSession?: (daemonSessionId: string) => boolean;
  readonly scanIntervalMs?: number;
  readonly now?: () => number;
}

interface EligibleLruCandidate {
  readonly kind: 'primary' | 'companion';
  readonly id: string;
  readonly idleMs: number;
  readonly lastActivityAt: number;
  readonly minLruIdleMs: number;
  readonly close: () => Promise<boolean>;
}

interface EvaluatedPrimaryCandidate {
  readonly candidate: PrimaryIdleCandidate;
  readonly phase1ThresholdMs: number | null;
  readonly tierLabel: 'automated_idle_ttl' | 'human_idle_ttl';
  readonly minFloorMs: number;
}

export function isDurableExternalSessionId(externalSessionId: string | null | undefined): boolean {
  if (typeof externalSessionId !== 'string') return false;
  const trimmed = externalSessionId.trim();
  return trimmed.length > 0 && trimmed !== '<pending>';
}

function isFrequentRoutine(routine: RoutineRecord): boolean {
  if (!routine.enabled) return false;
  if (routine.executionMode === 'script') return false;
  if (routine.scheduleKind === 'interval') {
    return typeof routine.intervalMs === 'number' && routine.intervalMs <= FREQUENT_ROUTINE_MAX_INTERVAL_MS;
  }
  if (routine.scheduleKind === 'cron' && routine.cronExpr) {
    try {
      const first = computeNextCronDate(routine.cronExpr, new Date(), { utc: false });
      const second = computeNextCronDate(routine.cronExpr, first, { utc: false });
      return second.getTime() - first.getTime() <= FREQUENT_ROUTINE_MAX_INTERVAL_MS;
    } catch {
      return false;
    }
  }
  return false;
}

function hasActiveFrequentRoutine(cand: PrimaryIdleCandidate, routines: readonly RoutineRecord[]): boolean {
  return routines.some(
    (r) =>
      r.conversationId === cand.conversationId &&
      (r.threadId ?? null) === cand.threadId &&
      r.partnerId === cand.partnerId &&
      isFrequentRoutine(r),
  );
}

function isPrimaryCandidateBlocked(
  cand: PrimaryIdleCandidate,
  deps: IdleReleaseWatcherDeps,
  routines: readonly RoutineRecord[],
): boolean {
  if (deps.getQueuedMessageCount(cand.scopeKey) > 0) return true;
  if (deps.listPendingPermissions(cand.conversationId).length > 0) return true;
  const runningRuns = deps.listRunningManagedHarnesses
    ? deps.listRunningManagedHarnesses(cand.conversationId)
    : deps.listManagedHarnesses(cand.conversationId);
  if (runningRuns.some((run) => run.status === 'running')) return true;
  return hasActiveFrequentRoutine(cand, routines);
}

function evaluatePrimaryCandidate(
  cand: PrimaryIdleCandidate,
  policy: IdleReleaseSettings,
  deps: IdleReleaseWatcherDeps,
): EvaluatedPrimaryCandidate {
  const conv = deps.getConversation(cand.conversationId);
  const origin = conv?.meta?.origin;
  const isAutomated = typeof origin === 'string' && origin !== 'human';
  const tierMinutes = isAutomated ? policy.automatedMinutes : policy.primaryMinutes;
  const tierLabel = isAutomated ? 'automated_idle_ttl' : 'human_idle_ttl';
  const minFloorMs = isDurableExternalSessionId(cand.externalSessionId) ? 0 : NON_RESUMABLE_MIN_IDLE_MS;
  const phase1ThresholdMs = tierMinutes > 0 ? Math.max(tierMinutes * 60_000, minFloorMs) : null;
  return { candidate: cand, phase1ThresholdMs, tierLabel, minFloorMs };
}

export class IdleReleaseWatcher {
  readonly #deps: IdleReleaseWatcherDeps;
  readonly #scanIntervalMs: number;
  readonly #now: () => number;
  readonly #orphanFirstSeenIdleAt = new Map<string, number>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #scanning = false;

  constructor(deps: IdleReleaseWatcherDeps) {
    this.#deps = deps;
    this.#scanIntervalMs = deps.scanIntervalMs ?? DEFAULT_IDLE_SCAN_INTERVAL_MS;
    this.#now = deps.now ?? (() => performance.now());
  }

  get isRunning(): boolean {
    return this.#timer !== undefined;
  }

  start(): void {
    if (this.#timer !== undefined || this.#scanIntervalMs <= 0) return;
    this.#timer = setInterval(() => {
      void this.scanNow().catch(() => undefined);
    }, this.#scanIntervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  async scanNow(): Promise<IdleReleaseSweepSummary> {
    const nowMs = this.#now();
    if (this.#scanning) {
      return { skipped: true, scannedAtMs: nowMs, reclaimedPrimary: [], reclaimedCompanion: [], reclaimedOrphanBroker: [], items: [] };
    }
    this.#scanning = true;
    try {
      return await this.#runSweep(nowMs);
    } finally {
      this.#scanning = false;
    }
  }

  async #runSweep(nowMs: number): Promise<IdleReleaseSweepSummary> {
    const policy = this.#deps.getSettings().idleRelease;
    const routines = this.#deps.listRoutines();
    const items: IdleReleaseReclaimedItem[] = [];
    const remainingCompanions = await this.#sweepCompanionPhase1(nowMs, policy, items);
    const remainingPrimary = await this.#sweepPrimaryPhase1(nowMs, policy, routines, items);
    await this.#sweepUnifiedLruCap(policy, remainingCompanions, remainingPrimary, items);
    await this.#sweepOrphanBrokerSessions(nowMs, policy, items);
    return {
      skipped: false,
      scannedAtMs: nowMs,
      reclaimedPrimary: items.filter((i) => i.kind === 'primary').map((i) => i.id),
      reclaimedCompanion: items.filter((i) => i.kind === 'companion').map((i) => i.id),
      reclaimedOrphanBroker: items.filter((i) => i.kind === 'orphan_broker').map((i) => i.id),
      items,
    };
  }

  async #sweepCompanionPhase1(
    nowMs: number,
    policy: IdleReleaseSettings,
    items: IdleReleaseReclaimedItem[],
  ): Promise<CompanionIdleCandidate[]> {
    const candidates = this.#deps.listCompanionCandidates?.(nowMs) ?? [];
    if (policy.companionMinutes <= 0 || !this.#deps.closeCompanionSession) return [...candidates];
    const thresholdMs = policy.companionMinutes * 60_000;
    const remaining: CompanionIdleCandidate[] = [];
    for (const cand of candidates) {
      if (cand.idleMs >= thresholdMs && (await this.#deps.closeCompanionSession(cand.conversationId, cand.lastActivityAt))) {
        items.push({ kind: 'companion', id: cand.conversationId, reason: 'companion_idle_ttl', idleMs: cand.idleMs });
      } else {
        remaining.push(cand);
      }
    }
    return remaining;
  }

  async #sweepPrimaryPhase1(
    nowMs: number,
    policy: IdleReleaseSettings,
    routines: readonly RoutineRecord[],
    items: IdleReleaseReclaimedItem[],
  ): Promise<EvaluatedPrimaryCandidate[]> {
    const remaining: EvaluatedPrimaryCandidate[] = [];
    for (const cand of this.#deps.listPrimaryCandidates(nowMs)) {
      if (isPrimaryCandidateBlocked(cand, this.#deps, routines)) continue;
      const evaluated = evaluatePrimaryCandidate(cand, policy, this.#deps);
      if (evaluated.phase1ThresholdMs !== null && cand.idleMs >= evaluated.phase1ThresholdMs) {
        if (await this.#deps.closePrimarySession(cand.scopeKey, cand.turnGeneration)) {
          items.push({ kind: 'primary', id: cand.scopeKey, reason: evaluated.tierLabel, idleMs: cand.idleMs });
          continue;
        }
      }
      remaining.push(evaluated);
    }
    return remaining;
  }

  async #sweepUnifiedLruCap(
    policy: IdleReleaseSettings,
    companions: readonly CompanionIdleCandidate[],
    primaries: readonly EvaluatedPrimaryCandidate[],
    items: IdleReleaseReclaimedItem[],
  ): Promise<void> {
    if (policy.maxIdleResident <= 0) return;
    const pool: EligibleLruCandidate[] = [];
    for (const c of companions) {
      if (!this.#deps.closeCompanionSession) continue;
      pool.push({
        kind: 'companion', id: c.conversationId, idleMs: c.idleMs, lastActivityAt: c.lastActivityAt,
        minLruIdleMs: LRU_MIN_IDLE_MS, close: () => this.#deps.closeCompanionSession!(c.conversationId, c.lastActivityAt),
      });
    }
    for (const p of primaries) {
      pool.push({
        kind: 'primary', id: p.candidate.scopeKey, idleMs: p.candidate.idleMs, lastActivityAt: p.candidate.lastActivityAt,
        minLruIdleMs: Math.max(LRU_MIN_IDLE_MS, p.minFloorMs),
        close: () => this.#deps.closePrimarySession(p.candidate.scopeKey, p.candidate.turnGeneration),
      });
    }
    if (pool.length <= policy.maxIdleResident) return;
    const sorted = pool.sort((a, b) => b.idleMs - a.idleMs || a.lastActivityAt - b.lastActivityAt);
    let toEvict = Math.min(pool.length - policy.maxIdleResident, MAX_LRU_EVICTIONS_PER_SWEEP);
    for (const entry of sorted) {
      if (toEvict <= 0) break;
      if (entry.idleMs < entry.minLruIdleMs) continue;
      if (await entry.close()) {
        items.push({ kind: entry.kind, id: entry.id, reason: 'lru_resident_cap', idleMs: entry.idleMs });
        toEvict -= 1;
      }
    }
  }

  async #sweepOrphanBrokerSessions(
    nowMs: number,
    policy: IdleReleaseSettings,
    items: IdleReleaseReclaimedItem[],
  ): Promise<void> {
    const client = this.#deps.getBrokerClientIfConnected?.();
    if (!client) return;
    const descriptors = await client.listSessions().catch(() => null);
    if (!descriptors) return;
    const liveIds = this.#collectLiveDaemonIds();
    const seenIds = new Set(descriptors.map((d) => d.daemonSessionId));
    for (const tracked of [...this.#orphanFirstSeenIdleAt.keys()]) {
      if (!seenIds.has(tracked) || liveIds.has(tracked)) this.#orphanFirstSeenIdleAt.delete(tracked);
    }
    for (const desc of descriptors) {
      await this.#reapOrphanIfExpired(client, desc, liveIds, policy, nowMs, items);
    }
  }

  async #reapOrphanIfExpired(
    client: SessionRunnerBrokerClient,
    desc: { daemonSessionId: string; partnerId: string; state: string; activeTurnId: string | null; pendingPermissions: readonly unknown[]; externalSessionId?: string },
    liveIds: Set<string>,
    policy: IdleReleaseSettings,
    nowMs: number,
    items: IdleReleaseReclaimedItem[],
  ): Promise<void> {
    const isIdleOrphan = !liveIds.has(desc.daemonSessionId) && desc.state === 'idle'
      && desc.activeTurnId === null && desc.pendingPermissions.length === 0;
    if (!isIdleOrphan) {
      this.#orphanFirstSeenIdleAt.delete(desc.daemonSessionId);
      return;
    }
    const thresholdMs = this.#resolveOrphanThresholdMs(desc, policy);
    if (thresholdMs === null) return;
    const firstSeen = this.#orphanFirstSeenIdleAt.get(desc.daemonSessionId);
    if (firstSeen === undefined) {
      this.#orphanFirstSeenIdleAt.set(desc.daemonSessionId, nowMs);
      return;
    }
    const idleMs = Math.max(0, nowMs - firstSeen);
    if (idleMs < thresholdMs) return;
    await client.request('session.close', { daemonSessionId: desc.daemonSessionId }).catch(() => undefined);
    this.#orphanFirstSeenIdleAt.delete(desc.daemonSessionId);
    items.push({ kind: 'orphan_broker', id: desc.daemonSessionId, reason: 'orphan_idle_broker', idleMs });
  }

  #collectLiveDaemonIds(): Set<string> {
    const liveIds = new Set<string>(this.#deps.listLivePrimaryDaemonIds());
    for (const id of this.#deps.listLiveCompanionDaemonIds?.() ?? []) liveIds.add(id);
    const runningRuns = this.#deps.listRunningManagedHarnesses
      ? this.#deps.listRunningManagedHarnesses()
      : this.#deps.listManagedHarnesses();
    for (const run of runningRuns) {
      if (run.status === 'running') liveIds.add(run.daemonSessionId);
    }
    return liveIds;
  }

  #resolveOrphanThresholdMs(
    desc: { daemonSessionId: string; partnerId: string; externalSessionId?: string },
    policy: IdleReleaseSettings,
  ): number | null {
    if (desc.partnerId === 'companion_distiller') {
      return policy.companionMinutes > 0 ? policy.companionMinutes * 60_000 : null;
    }
    const isKnownScope = this.#deps.hasKnownScopeDaemonSession?.(desc.daemonSessionId) ?? true;
    if (isKnownScope && policy.primaryMinutes <= 0) return null;
    const targetMinutes = policy.primaryMinutes > 0 ? policy.primaryMinutes : 15;
    const minFloor = isDurableExternalSessionId(desc.externalSessionId) ? 0 : NON_RESUMABLE_MIN_IDLE_MS;
    return Math.max(targetMinutes * 60_000, minFloor);
  }
}
