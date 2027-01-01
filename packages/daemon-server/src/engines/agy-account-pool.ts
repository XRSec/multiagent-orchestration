/**
 * Purpose: Multi-Antigravity account pool manager for routing, leases, health failover, usage refresh, and CRUD.
 * Context: Coordinates per-account isolated dirs under <stateDir>/engines/antigravity/accounts/<id> and store metadata.
 * Exports/Usage: Export AgyAccountPool, computeAgyAccountStatus, AgyLaunchIsolation from './agy-account-pool.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./agy-isolated-auth.ts, and ./engine-store.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgyAccountDeleteResult,
  AgyAccountMetadataRecord,
  AgyAccountMutationResult,
  AgyAccountStatus,
  AgyPoolStrategy,
  AntigravityAccountSummary,
  AntigravityAccountsSnapshot,
  AntigravityBrowserLoginStatus,
  AntigravityHeadlessLoginStatus,
  StoredAntigravityToken,
  UpdateAgyAccountInput,
  UpdateAgyAllocationsInput,
} from '../contracts.ts';
import {
  filterNonExhaustedAccountsForModel,
  inferAgyModelBucket,
  isPreferredAccountAllowedForModel,
  selectModelWeightedAccount,
} from './agy-account-allocation.ts';
import { buildUpsertedAccountRecord, isPlaceholderAgyLabel, verifyAccountAgyTokenViaAcp } from './agy-account-import.ts';
import { buildUsageProbeAccountPatch, probeAgyUsage, type AgyUsageProbeResult } from './agy-account-usage.ts';
import { extractAgyTokenEmailCaseInsensitive, resolveActiveAgyTokenFile, type AgyCredentialSlot } from './agy-credential-slot.ts';
import {
  buildAgyAccountAcpIsolation,
  buildAgyAccountCliEnv,
  computeAgyAccountFingerprint,
  migrateLegacyAgyHomeIfNeeded,
  removeAccountAgyDir,
  resolveAccountAgyAuthPaths,
  writeAccountAgyTokenAtomic,
  type AgyAccountAuthPaths,
} from './agy-isolated-auth.ts';
import { AntigravityTokenError } from './agy-token-import.ts';
import { DEFAULT_PASSIVE_COOLDOWN_MS, parseAgyQuotaExhaustedError } from './agy-passive-quota.ts';
import {
  clearAgyUsageFailureBackoff,
  readAgyUsageThrottleState,
  recordAgyUsageActivity,
  recordAgyUsageFailure,
  recordAgyUsageProbeResult,
  shouldRefreshAgyUsage,
} from './agy-usage-throttle.ts';
import type { EngineConfigStore } from './engine-store.ts';

export interface AgyLaunchIsolation {
  readonly accountId: string;
  readonly accountDir: string;
  readonly geminiDir: string;
  readonly appDataDir: 'antigravity-cli';
  readonly extraEnv: Record<string, string>;
}

export type AgyAccountUsageProbeFn = (
  binaryPath: string | null,
  extraEnv?: Record<string, string>,
) => Promise<AgyUsageProbeResult>;

export type AgyAccountTierProbeFn = (input: {
  binaryPath: string;
  geminiDir: string;
  tokenPath: string;
  cwd: string;
  extraEnv: Record<string, string>;
}) => Promise<{ subscriptionTier?: string | null }>;

const DEFAULT_BROWSER_LOGIN_STATUS: AntigravityBrowserLoginStatus = {
  running: false,
  startedAt: null,
  stage: null,
  lastError: null,
};

export function computeAgyAccountStatus(record: AgyAccountMetadataRecord, nowMs = Date.now()): AgyAccountStatus {
  if (record.loggedOut === true) return 'logged-out';
  if (record.paused) return 'paused';
  if (record.verificationRequired) return 'verification-required';
  if (record.cooldownUntil) {
    const ts = Date.parse(record.cooldownUntil);
    if (Number.isFinite(ts) && ts > nowMs) return 'cooldown';
  }
  return 'ready';
}

export class AgyAccountPool {
  readonly #stateDir: string;
  readonly #store: EngineConfigStore;
  readonly #leases = new Map<string, number>();
  readonly #assignedCountsByBucket = new Map<string, Map<string, number>>();
  #rrCursor = 0;
  #migratedChecked = false;

  constructor(options: { stateDir: string; store: EngineConfigStore }) {
    this.#stateDir = path.resolve(options.stateDir);
    this.#store = options.store;
  }

  get stateDir(): string {
    return this.#stateDir;
  }

  ensureMigrated(): void {
    if (this.#migratedChecked) return;
    this.#migratedChecked = true;
    if (this.#store.listAgyAccounts().length > 0) { this.backfillMissingAccountEmails(); return; }
    const markerPath = path.join(this.#stateDir, 'engines', 'antigravity', 'accounts', '.legacy-migrated');
    if (fs.existsSync(markerPath)) return;
    const migrated = migrateLegacyAgyHomeIfNeeded(this.#stateDir);
    if (!migrated) return;
    const now = new Date().toISOString();
    this.#store.upsertAgyAccount(
      {
        id: migrated.accountId,
        label: migrated.label,
        email: migrated.email,
        fingerprint: migrated.fingerprint,
        subscriptionTier: null,
        paused: false,
        weight: 1,
        concurrencyLimit: null,
        verificationRequired: false,
        verificationUrl: null,
        quotaGroups: [],
        quotaUpdatedAt: null,
        cooldownUntil: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      },
      { setDefault: true },
    );
    this.#store.setAgyUseImportedTokenFile(false);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(markerPath, `${now}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  private backfillMissingAccountEmails(): void {
    for (const acc of this.#store.listAgyAccounts()) {
      if (acc.email) continue;
      const resolved = resolveActiveAgyTokenFile(path.dirname(resolveAccountAgyAuthPaths(this.#stateDir, acc.id).tokenPath));
      if (!resolved.exists) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(resolved.tokenPath, 'utf8')) as Record<string, unknown>;
        const email = extractAgyTokenEmailCaseInsensitive(raw) || (typeof raw.email === 'string' ? raw.email.trim() : '');
        if (!email) continue;
        const nextLabel = isPlaceholderAgyLabel(acc.label) ? email : acc.label;
        this.#store.upsertAgyAccount({ ...acc, email, label: nextLabel, updatedAt: new Date().toISOString() });
      } catch { /* ignore unreadable token file */ }
    }
  }

  getActiveLeases(accountId: string): number {
    return this.#leases.get(accountId) ?? 0;
  }

  acquireLease(accountId: string): () => void {
    this.#leases.set(accountId, this.getActiveLeases(accountId) + 1);
    try {
      recordAgyUsageActivity(resolveAccountAgyAuthPaths(this.#stateDir, accountId).accountDir);
    } catch { /* best-effort activity timestamp */ }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseLease(accountId);
    };
  }

  releaseLease(accountId: string): void {
    const next = this.getActiveLeases(accountId) - 1;
    if (next <= 0) this.#leases.delete(accountId);
    else this.#leases.set(accountId, next);
  }

  toSummary(record: AgyAccountMetadataRecord, defaultId: string | null, nowMs = Date.now()): AntigravityAccountSummary {
    return {
      ...record,
      activeLeases: this.getActiveLeases(record.id),
      status: computeAgyAccountStatus(record, nowMs),
      isDefault: defaultId === record.id,
    };
  }

  listAccounts(nowMs = Date.now()): AntigravityAccountSummary[] {
    this.ensureMigrated();
    const defaultId = this.#store.getDefaultAgyAccountId();
    return this.#store.listAgyAccounts().map((a) => this.toSummary(a, defaultId, nowMs));
  }

  getSnapshot(
    browserLogin?: AntigravityBrowserLoginStatus,
    nowMs = Date.now(),
    headlessLogin?: AntigravityHeadlessLoginStatus,
  ): AntigravityAccountsSnapshot {
    this.ensureMigrated();
    const cfg = this.#store.getConfig();
    const defaultId = cfg.activeAgyAccountId;
    return {
      strategy: cfg.agyPoolStrategy,
      defaultAccountId: defaultId,
      accounts: cfg.agyAccounts.map((a) => this.toSummary(a, defaultId, nowMs)),
      browserLogin: browserLogin ?? DEFAULT_BROWSER_LOGIN_STATUS,
      ...(headlessLogin ? { headlessLogin } : {}),
    };
  }

  findByFingerprint(fingerprint: string): AgyAccountMetadataRecord | null {
    this.ensureMigrated();
    return this.#store.findAgyAccountByFingerprint(fingerprint);
  }

  selectAccount(opts?: {
    preferredAccountId?: string;
    modelId?: string | null;
    excludeIds?: ReadonlySet<string>;
    now?: number;
    peek?: boolean;
  }): AgyAccountMetadataRecord | null {
    this.ensureMigrated();
    const nowMs = opts?.now ?? Date.now();
    const cfg = this.#store.getConfig();
    const eligible = cfg.agyAccounts.filter(
      (a) => !opts?.excludeIds?.has(a.id) && computeAgyAccountStatus(a, nowMs) === 'ready',
    );
    if (eligible.length === 0) return null;
    const preferred = this.pickPreferredAccount(eligible, opts?.preferredAccountId, opts?.modelId);
    if (preferred) return preferred;
    const poolEligible = opts?.modelId ? filterNonExhaustedAccountsForModel(eligible, opts.modelId) : eligible;
    return this.selectByStrategy(cfg.agyPoolStrategy, poolEligible, cfg.activeAgyAccountId, opts);
  }

  private pickPreferredAccount(
    eligible: readonly AgyAccountMetadataRecord[],
    preferredAccountId?: string,
    modelId?: string | null,
  ): AgyAccountMetadataRecord | null {
    if (!preferredAccountId) return null;
    const preferred = eligible.find((a) => a.id === preferredAccountId);
    if (!preferred) return null;
    return isPreferredAccountAllowedForModel(preferred, eligible, modelId) ? preferred : null;
  }

  private selectByStrategy(
    strategy: AgyPoolStrategy,
    eligible: readonly AgyAccountMetadataRecord[],
    defaultId: string | null,
    opts?: { modelId?: string | null; peek?: boolean },
  ): AgyAccountMetadataRecord | null {
    if (strategy === 'order') return this.pickByOrder(eligible, defaultId);
    if (strategy === 'round-robin') return this.pickRoundRobin(eligible, opts?.peek === true);
    if (strategy === 'model-weighted') {
      return this.selectByModelWeighted(eligible, opts?.modelId, defaultId, opts?.peek === true);
    }
    return this.pickLeastBusy(eligible, defaultId);
  }

  private pickByOrder(
    eligible: readonly AgyAccountMetadataRecord[],
    defaultId: string | null,
  ): AgyAccountMetadataRecord {
    const defaultMatch = defaultId ? eligible.find((a) => a.id === defaultId) : undefined;
    return defaultMatch ?? eligible[0];
  }

  private pickRoundRobin(eligible: readonly AgyAccountMetadataRecord[], peek: boolean): AgyAccountMetadataRecord {
    const idx = this.#rrCursor % eligible.length;
    if (!peek) this.#rrCursor = (idx + 1) % eligible.length;
    return eligible[idx];
  }

  private selectByModelWeighted(
    eligible: readonly AgyAccountMetadataRecord[],
    modelId: string | null | undefined,
    defaultAccountId: string | null,
    peek: boolean,
  ): AgyAccountMetadataRecord | null {
    const bucketKey = inferAgyModelBucket(modelId) ?? '__default__';
    let bucketCounts = this.#assignedCountsByBucket.get(bucketKey);
    if (!bucketCounts) {
      bucketCounts = new Map<string, number>();
      if (!peek) this.#assignedCountsByBucket.set(bucketKey, bucketCounts);
    }
    const chosen = selectModelWeightedAccount({
      eligible,
      modelId,
      activeLeasesByAccount: this.#leases,
      assignedCountsByAccount: bucketCounts,
      defaultAccountId,
    });
    if (chosen && !peek) {
      bucketCounts.set(chosen.id, (bucketCounts.get(chosen.id) ?? 0) + 1);
    }
    return chosen;
  }

  private pickLeastBusy(eligible: readonly AgyAccountMetadataRecord[], defaultId: string | null): AgyAccountMetadataRecord {
    const scored = eligible.map((account, index) => {
      const leases = this.getActiveLeases(account.id);
      const underLimit = account.concurrencyLimit === null || account.concurrencyLimit <= 0 || leases < account.concurrencyLimit;
      const ratio = leases / Math.max(1, account.weight);
      return { account, index, underLimit, ratio, isDefault: account.id === defaultId };
    });
    scored.sort((a, b) => {
      if (a.underLimit !== b.underLimit) return a.underLimit ? -1 : 1;
      if (a.ratio !== b.ratio) return a.ratio - b.ratio;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.index - b.index;
    });
    return scored[0].account;
  }

  resolveLaunchIsolation(preferredAccountId?: string, modelId?: string | null): AgyLaunchIsolation | null {
    const selected = this.selectAccount({ preferredAccountId, modelId });
    if (!selected) return null;
    const paths = resolveAccountAgyAuthPaths(this.#stateDir, selected.id);
    fs.mkdirSync(paths.accountDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.geminiDir, { recursive: true, mode: 0o700 });
    return { accountId: selected.id, accountDir: paths.accountDir, ...buildAgyAccountAcpIsolation(paths) };
  }

  markAccountCooldown(id: string, durationMs: number, error?: string): AgyAccountMetadataRecord | null {
    this.ensureMigrated();
    const until = new Date(Date.now() + Math.max(1_000, durationMs)).toISOString();
    return this.#store.updateAgyAccount(id, { cooldownUntil: until, lastError: error ?? null });
  }

  recordPassiveAccountError(
    accountId: string, errorText: string, nowMs = Date.now(),
  ): { cooledDown: boolean; cooldownUntil?: string; reason?: string } {
    const parsed = parseAgyQuotaExhaustedError(errorText, nowMs);
    if (!parsed.exhausted) return { cooledDown: false };
    const ms = parsed.cooldownMs ?? DEFAULT_PASSIVE_COOLDOWN_MS;
    const until = parsed.cooldownUntilIso ?? new Date(nowMs + ms).toISOString();
    const reason = parsed.reason ?? errorText.slice(0, 300);
    this.ensureMigrated();
    const updated = this.#store.updateAgyAccount(accountId, { cooldownUntil: until, lastError: reason });
    if (!updated) return { cooledDown: false };
    try { recordAgyUsageFailure(resolveAccountAgyAuthPaths(this.#stateDir, accountId).accountDir, nowMs); } catch { /* best-effort throttle backoff */ }
    return { cooledDown: true, cooldownUntil: until, reason };
  }

  markAccountVerificationRequired(id: string, verificationUrl: string | null, error?: string): AgyAccountMetadataRecord | null {
    this.ensureMigrated();
    return this.#store.updateAgyAccount(id, { verificationRequired: true, verificationUrl, lastError: error ?? null });
  }

  clearAccountHealthFlags(id: string): AgyAccountMetadataRecord | null {
    this.ensureMigrated();
    try { clearAgyUsageFailureBackoff(resolveAccountAgyAuthPaths(this.#stateDir, id).accountDir); } catch { /* best-effort throttle backoff reset */ }
    return this.#store.updateAgyAccount(id, { cooldownUntil: null, verificationRequired: false, verificationUrl: null, lastError: null });
  }

  markAccountLoggedOut(id: string): AgyAccountMetadataRecord | null {
    this.ensureMigrated();
    try { clearAgyUsageFailureBackoff(resolveAccountAgyAuthPaths(this.#stateDir, id).accountDir); } catch { /* best-effort throttle backoff reset */ }
    return this.#store.updateAgyAccount(id, {
      loggedOut: true,
      cooldownUntil: null,
      verificationRequired: false,
      verificationUrl: null,
      lastError: null,
    });
  }

  upsertImportedAccount(
    input: { token: StoredAntigravityToken; label?: string | null; emailOverride?: string | null; subscriptionTier?: string | null; accountId?: string },
    options?: { setDefault?: boolean; skipWrite?: boolean; slot?: AgyCredentialSlot },
  ): { account: AntigravityAccountSummary; action: 'created' | 'updated'; paths: AgyAccountAuthPaths } {
    this.ensureMigrated();
    const email = input.emailOverride?.trim() || input.token.id_token_email?.trim() || null;
    const normalizedToken: StoredAntigravityToken = email && !input.token.id_token_email ? { ...input.token, id_token_email: email } : input.token;
    const fingerprint = computeAgyAccountFingerprint(email, normalizedToken.token.refresh_token);
    const existing = this.#store.findAgyAccountByFingerprint(fingerprint);
    const id = existing?.id ?? input.accountId ?? `agy-${randomUUID().slice(0, 8)}`;
    const paths = resolveAccountAgyAuthPaths(this.#stateDir, id);
    if (!options?.skipWrite) writeAccountAgyTokenAtomic(paths, normalizedToken, options?.slot);
    const record = buildUpsertedAccountRecord(input, existing, id, email, fingerprint);
    const cfg = this.#store.upsertAgyAccount(record, { setDefault: options?.setDefault });
    this.#store.setAgyUseImportedTokenFile(false);
    try { clearAgyUsageFailureBackoff(paths.accountDir); } catch { /* best-effort throttle backoff reset */ }
    return { account: this.toSummary(record, cfg.activeAgyAccountId), action: existing ? 'updated' : 'created', paths };
  }

  updateAccount(id: string, patch: UpdateAgyAccountInput, browserLogin?: AntigravityBrowserLoginStatus): AgyAccountMutationResult {
    this.ensureMigrated();
    const updated = this.#store.updateAgyAccount(id, {
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
      ...(patch.weight !== undefined ? { weight: patch.weight } : {}),
      ...(patch.concurrencyLimit !== undefined ? { concurrencyLimit: patch.concurrencyLimit > 0 ? patch.concurrencyLimit : null } : {}),
      ...(patch.setDefault !== undefined ? { setDefault: patch.setDefault } : {}),
      ...(patch.plan !== undefined ? { plan: patch.plan } : {}),
      ...(patch.modelWeights !== undefined ? { modelWeights: patch.modelWeights } : {}),
    });
    if (!updated) throw new AntigravityTokenError(404, 'AGY_ACCOUNT_NOT_FOUND', `Antigravity account not found: ${id}`);
    const snapshot = this.getSnapshot(browserLogin);
    return { account: this.toSummary(updated, snapshot.defaultAccountId), snapshot };
  }

  updateAllocations(input: UpdateAgyAllocationsInput, browserLogin?: AntigravityBrowserLoginStatus): AntigravityAccountsSnapshot {
    this.ensureMigrated();
    if (input.strategy !== undefined) {
      this.#store.setAgyPoolStrategy(input.strategy);
    }
    for (const item of input.accounts) {
      const existing = this.#store.getAgyAccount(item.id);
      if (!existing) continue;
      const mergedWeights = item.modelWeights !== undefined ? { ...(existing.modelWeights ?? {}), ...item.modelWeights } : undefined;
      this.#store.updateAgyAccount(item.id, {
        ...(item.plan !== undefined ? { plan: item.plan } : {}),
        ...(item.weight !== undefined ? { weight: item.weight } : {}),
        ...(mergedWeights !== undefined ? { modelWeights: mergedWeights } : {}),
      });
    }
    return this.getSnapshot(browserLogin);
  }

  deleteAccount(id: string, browserLogin?: AntigravityBrowserLoginStatus): AgyAccountDeleteResult {
    this.ensureMigrated();
    if (!this.#store.deleteAgyAccount(id)) throw new AntigravityTokenError(404, 'AGY_ACCOUNT_NOT_FOUND', `Antigravity account not found: ${id}`);
    this.#leases.delete(id);
    for (const counts of this.#assignedCountsByBucket.values()) counts.delete(id);
    removeAccountAgyDir(this.#stateDir, id);
    return { deletedId: id, snapshot: this.getSnapshot(browserLogin) };
  }

  updatePoolStrategy(strategy: AgyPoolStrategy, browserLogin?: AntigravityBrowserLoginStatus): AntigravityAccountsSnapshot {
    this.ensureMigrated();
    this.#store.setAgyPoolStrategy(strategy);
    return this.getSnapshot(browserLogin);
  }

  reorderAccounts(orderedIds: readonly string[], browserLogin?: AntigravityBrowserLoginStatus): AntigravityAccountsSnapshot {
    this.ensureMigrated();
    this.#store.reorderAgyAccounts(orderedIds);
    return this.getSnapshot(browserLogin);
  }

  private persistUsageProbeResult(
    accountId: string, accountDir: string, probe: AgyUsageProbeResult, existing: AgyAccountMetadataRecord, opts?: { probeStartedAtMs?: number; nowMs?: number },
  ): AgyAccountMetadataRecord | null {
    try { recordAgyUsageProbeResult(accountDir, { ok: probe.ok, quotaGroups: probe.quotaGroups, nowMs: opts?.nowMs }); }
    catch { /* best-effort throttle persistence */ }
    return this.#store.updateAgyAccount(accountId, buildUsageProbeAccountPatch(probe, existing, opts));
  }

  private async probeAccountTierSafe(
    binaryPath: string | null, paths: AgyAccountAuthPaths, hasCustomUsageProbe: boolean,
    options?: { cwd?: string; probeTierFn?: AgyAccountTierProbeFn },
  ): Promise<string | null> {
    if (!binaryPath || (!options?.probeTierFn && hasCustomUsageProbe)) return null;
    const { extraEnv } = buildAgyAccountAcpIsolation(paths);
    const cwd = options?.cwd ?? paths.accountDir;
    try {
      const res = options?.probeTierFn
        ? await options.probeTierFn({ binaryPath, geminiDir: paths.geminiDir, tokenPath: paths.tokenPath, cwd, extraEnv })
        : await verifyAccountAgyTokenViaAcp({ binaryPath, geminiDir: paths.geminiDir, cwd, extraEnv });
      return typeof res?.subscriptionTier === 'string' && res.subscriptionTier.trim() ? res.subscriptionTier.trim() : null;
    } catch { return null; }
  }

  async refreshAccountUsage(
    accountId: string, binaryPath: string | null, probeUsageFn?: AgyAccountUsageProbeFn,
    browserLogin?: AntigravityBrowserLoginStatus,
    options?: { force?: boolean; nowMs?: number; cwd?: string; probeTierFn?: AgyAccountTierProbeFn; skipTierProbeIfKnown?: boolean },
  ): Promise<AgyAccountMutationResult> {
    this.ensureMigrated();
    const existing = this.#store.getAgyAccount(accountId);
    if (!existing) throw new AntigravityTokenError(404, 'AGY_ACCOUNT_NOT_FOUND', `Antigravity account not found: ${accountId}`);
    if (existing.loggedOut === true) throw new AntigravityTokenError(409, 'AGY_ACCOUNT_LOGGED_OUT', `Antigravity account is logged out: ${accountId}`);
    const paths = resolveAccountAgyAuthPaths(this.#stateDir, accountId);
    const decision = shouldRefreshAgyUsage({ state: readAgyUsageThrottleState(paths.accountDir), nowMs: options?.nowMs, force: options?.force });
    if (!decision.shouldRefresh && (existing.quotaGroups.length > 0 || decision.reason === 'failure-backoff')) {
      const snapshot = this.getSnapshot(browserLogin, options?.nowMs);
      return { account: this.toSummary(existing, snapshot.defaultAccountId, options?.nowMs), snapshot };
    }
    const skipTierProbe = Boolean(options?.skipTierProbeIfKnown && existing.subscriptionTier?.trim());
    const probeStartedAtMs = options?.nowMs ?? Date.now();
    const [usageProbe, probedTier] = await Promise.all([
      (probeUsageFn ?? probeAgyUsage)(binaryPath, buildAgyAccountCliEnv(paths.accountDir)),
      skipTierProbe ? Promise.resolve(null) : this.probeAccountTierSafe(binaryPath, paths, Boolean(probeUsageFn), options),
    ]);
    const probe: AgyUsageProbeResult = usageProbe.subscriptionTier !== undefined || !probedTier ? usageProbe : { ...usageProbe, subscriptionTier: probedTier };
    const updated = this.persistUsageProbeResult(accountId, paths.accountDir, probe, this.#store.getAgyAccount(accountId) ?? existing, { probeStartedAtMs, nowMs: options?.nowMs });
    const snapshot = this.getSnapshot(browserLogin, options?.nowMs);
    return { account: this.toSummary(updated ?? existing, snapshot.defaultAccountId, options?.nowMs), snapshot };
  }
}
