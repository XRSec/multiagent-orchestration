---
doc_id: MBOT-DESIGN-11
status: CURRENT
version: 1.0.0
last_verified: 2026-12-21
language: en-US
---

# Shard 11: Smart Routes, AGY Multi-Account Pool & Auto-Failover

Parent router: [../INDEX.md](../INDEX.md). Authoritative architecture specification for composite **Smart Routes**, **Antigravity (`agy`) multi-account quota pooling**, **recoverable routing & pseudo-success failover**, **capability-verified effort levels**, and **cross-harness `/continue` + epoch rotation**. Complements [Shard 07](07-settings-engines-and-model-routing.md).

---

## 1. Composite Smart Routes (`route:<id>`)

Composite Smart Routes decouple logical model selection (`route:<id>`) from single-engine or single-provider outages across `agy` and `claude-code`.

### 1.1 Persistence & REST Surface
- **Store (`packages/daemon-server/src/engines/smart-route-store.ts`)**: `SmartRouteStore` persists `SmartRouteRecord` entries atomically to `<dataDir>/smart-routes.json`, generating stable slugs, clamping per-source weights to `1..100` (`normalizeSmartRouteSourceWeight`, default `50`), and pruning orphaned sources when a provider profile is deleted (`pruneProviderSources`).
- **HTTP Routes (`packages/daemon-server/src/http/smart-routes-routes.ts`)**: `buildSmartRoutesRoutes` exposes `GET /api/models/routes`, `PUT /api/models/routes`, `DELETE /api/models/routes/:id`, and read-only dry-run endpoints `POST /api/smart-routes/:id/dry-run` and `POST /api/models/routes/:id/dry-run`.

### 1.2 Selection Strategies, Presets & Tier Fallback
`resolveSmartRouteTarget` (`packages/daemon-server/src/engines/smart-route-resolver.ts`) filters out `excludedSourceKeys` (visited failed sources during failover) and unavailable sources (`createEngineRouteSourceAvailabilityChecker` / `createManagedRouteSourceAvailabilityChecker`), then selects a target:

| Strategy / Preset | Ranking & Tie-Breaking Invariant | Primary Consumer |
| :--- | :--- | :--- |
| **`ordered`** | Strict list order; returns the first unexcluded, available source | Deterministic primary -> backup provider chains |
| **`auto` (`balanced`)** | Tier rank (`primary < secondary < fallback`) -> `weight` (`1..100` desc) -> `remainingPercent` (desc) -> `activeLeases` (asc) -> declaration index | Default multi-source load balancing |
| **`auto` (`speed`)** | Composite `presetScore` rewarding fast-model tokens (`flash`, `haiku`, `mini`, `lite`), higher tier/weight, and lower `activeLeases` (`-6 * clampedLeases`) | Low-latency auxiliary, `/btw`, and quick subagent turns |
| **`auto` (`quality`)** | Composite `presetScore` prioritizing tier rank (`(2 - tierRank) * 25`), capability tokens (`opus`/`reasoning`/`thinking`/`max` > `pro`/`neon`/`sonnet`), and higher `remainingPercent` | High-stakes implementation and verification turns |

- **Default Tier Inference**: `inferDefaultSmartRouteSourceTier` defaults unlabelled native AGY OAuth sources (`engine === 'agy' && !providerId`) to `'primary'` and all other sources to `'fallback'`.
- **Zero-Mutation Dry-Run (`packages/daemon-server/src/engines/smart-route-dry-run.ts`)**: `evaluateSmartRouteDryRun` ranks active routes alongside `peekBestReadyAgyAccount` without acquiring leases, advancing round-robin cursors, or mutating store state, returning `selectedTarget`, `selectionReason`, and `skippedSources`.

### 1.3 Precedence & Inherited Fallback Resolution
- **Conversation & Coordinator Scope (`packages/daemon-server/src/orchestrator/default-startup-route-helper.ts`, `scope-session-reselection.ts`)**: `resolveEffectiveRoutingModel` enforces deterministic precedence: conversation/topic `modelOverride` -> explicit launch `modelOverride` -> `partner.defaultModel` -> global `settings.defaultStartupModel`. `assertSmartRouteHasAvailableSource` fails fast with HTTP `409` (`SMART_ROUTE_NO_AVAILABLE_SOURCE`) before session spawn when all route sources are unconfigured.
- **Managed Subagent Fallback (`packages/daemon-server/src/orchestrator/managed-harness-route-candidates.ts`)**: When no explicit model is supplied, `resolveInheritedFallbackCandidate` evaluates:
  1. Unpinned child inheritance of a parent `route:<id>` model (preferring parent engine within the route when unlocked).
  2. Explicit target partner settings (`partner.harnessModels[preferredHarness]` -> `partner.defaultModel` -> sibling `harnessModels`).
  3. Parent `passiveModels[preferredHarness]`.
  4. Workbench Smart Routes (`settings.defaultAuxModel`, `settings.defaultStartupModel`) -> workbench `defaultPassiveModels`.
  5. Active Claude provider slots (`subagentModel` / `defaultModel`) -> direct workbench `defaultAuxModel` / `defaultStartupModel` -> harness default (`resolveHarnessDefaultChoice`).

---

## 2. Antigravity (`agy`) Multi-Account Quota Pool

`AgyAccountPool` (`packages/daemon-server/src/engines/agy-account-pool.ts`) isolates each Antigravity identity under `<stateDir>/engines/antigravity/accounts/<id>` (`agy-isolated-auth.ts`) and selects accounts across four pool strategies (`AGY_POOL_STRATEGIES`: `'model-weighted' | 'least-busy' | 'round-robin' | 'order'`).

### 2.1 Plan Tiers, Model Buckets & Deficit Allocation
- **Model Buckets & Plan Tiers (`packages/daemon-server/src/contracts-agy-accounts.ts`, `agy-account-allocation.ts`)**:
  - `inferAgyModelBucket` classifies models into `AGY_MODEL_BUCKETS` (`'neon' | 'carbon' | 'claude' | 'hydrogen'`), mapping `claude` to the `3p` quota pool and Gemini families to the `gemini` pool (`inferAgyQuotaPoolForModel`).
  - `inferAgyAccountPlan` maps subscription strings into `AGY_ACCOUNT_PLANS` (`'ultra' | 'pro' | 'pro-trial' | 'pixel-pro' | 'student-pro' | 'free' | 'custom'`). Recommended default bucket weights prioritize `ultra` for `neon`/`carbon`/`claude` (`100`) while routing `hydrogen` (`100`) to `pro`, `pro-trial`, `pixel-pro`, `student-pro`, and `free` accounts (`getRecommendedModelWeightsForPlan`).
- **Quota-Aware Deficit Selection (`selectModelWeightedAccount`)**:
  1. Filters `ready` accounts (excluding `paused`, `loggedOut`, `verificationRequired`, and active `cooldownUntil`), preferring non-exhausted accounts (`filterNonExhaustedAccountsForModel`) and positive bucket weight (`filterCompatibleAccountsForModel`).
  2. Scales effective weight via `resolveQuotaWeightFactor(remainingPercent)`: `<= 0% -> 0`, `<= 5% -> 0.1`, `<= 15% -> 0.4`, `> 15% -> 1`.
  3. Picks the candidate under `concurrencyLimit` with the highest allocation deficit (`targetShare - actualShare`), breaking ties by `quotaRemaining`, `isDefault`, and declaration order.

### 2.2 Usage Probing, Compound Reset Parsing & Staggered Refresh
- **Quota CLI Probe (`packages/daemon-server/src/engines/agy-account-usage.ts`)**: `probeAgyUsage` runs `agy usage --json` with closed `stdin`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `AGY_USAGE_TIMEOUT_MS = 45_000`, and `AGY_USAGE_SIGKILL_GRACE_MS = 2_000`, parsing single-JSON or NDJSON envelopes into `gemini` and `3p` `5h`/`weekly` buckets.
- **Compound Passive Quota & Reset Parsing (`packages/daemon-server/src/engines/agy-passive-quota.ts`)**: `parseAgyQuotaExhaustedError` parses `429` / `RESOURCE_EXHAUSTED` / rate-limit errors, extracting ISO-8601 timestamps or compound multi-unit duration hints (`Retry-After` / `resets in|after` across `ms|s|m|h|d`, clamped to `[30_000ms, 24h]`, defaulting to `DEFAULT_PASSIVE_COOLDOWN_MS = 30 * 60_000`).
- **Staggered Background & Manual Batch Refresh (`packages/daemon-server/src/engines/agy-usage-refresher.ts`, `agy-usage-throttle.ts`)**:
  - `AgyUsageRefresher` schedules independent per-account intervals uniformly between `AGY_BG_REFRESH_MIN_MS` (`15 * 60_000` ms) and `AGY_BG_REFRESH_MAX_MS` (`50 * 60_000` ms), executing strictly one due account at a time (`#drainDueLoop`) while skipping `paused`, `loggedOut`, `verificationRequired`, and `403` `access_denied` (`ACCESS_DENIED_COOLDOWN_MS = 30 * 60_000`) accounts.
  - Persistent `usage-throttle.json` enforces `ACTIVE_USAGE_TTL_MS` (`1h`), `IDLE_USAGE_TTL_MS` (`12h`), `RESET_BOUNDARY_MIN_INTERVAL_MS` (`5m`), and exponential backoff (`5m` to `60m`).
  - Frontend batch refresh (`refreshAllAgyAccountsUsage` in `packages/web-ui/src/store/daemonStoreAgyPoolRefresh.ts`) defaults to `concurrency = 2` worker lanes (callers in `EnginesSettingsSection` pass `3`).

---

## 3. Recoverable Auto-Failover & Pseudo-Success Recovery

1. **Recoverable Error Matrix (`isRecoverableRoutingError` in `smart-route-resolver.ts`, `recoverableManagedFailure` in `managed-route-failover.ts`)**:
   - **Recoverable**: Anchored HTTP `401, 402, 403, 429, 500, 502, 503, 504`, `model_not_found` / unavailable model diagnostics, rate-limit / quota / overloaded / auth / billing / timeout / `STREAM_INTERRUPTED` / `TURN_STALLED`.
   - **Non-Recoverable (Fail Fast)**: `400, 404, 413, 422`, explicit invalid-request rejections, context-length breaches, permission denials, user aborts, and terminal `session_not_found` (`-32004`).
2. **AGY Account Error & Pseudo-Success Detection (`packages/daemon-server/src/orchestrator/agy-account-failover.ts`)**:
   - `classifyAgyAccountError` separates `#3501` verification (`verification-required`), Terms-of-Service blocks (`6h` cooldown), `429`/credits exhaustion (`15m` cooldown), and auth/executor-model failures (`10m` cooldown).
   - `extractStandalonePseudoSuccessAgyError` catches AGY turns that emit `turn_completed` containing only `⚠` warning lines (e.g., hidden quota exhaustion or TOS disablement) and feeds them through passive cooldown and failover recovery.
3. **Failover Budget (`packages/daemon-server/src/orchestrator/managed-harness-failover.ts`, `managed-route-failover.ts`)**:
   - `ManagedHarnessManager` shares one retry budget (`MAX_MANAGED_AGY_FAILOVER_RETRIES = 2`) under the same `runId`: on a recoverable failure, it first rotates to an unvisited `route:<id>` source (`nextManagedRouteSource`, rebuilding engine-specific isolation from scratch) or falls back to another ready AGY pool account before failing the run.

---

## 4. Capability-Verified Effort Levels & Cross-Harness `/continue`

- **Dynamic Capability Verification (`packages/daemon-server/src/engines/model-catalog.ts`, `claude-model-catalog.ts`)**: `probeAgyCatalogViaAcp` opens a zero-turn `agy acp` `session/new` handshake and iterates `session/set_config_option` per model to inspect actual `thought_level` / `reasoning_effort` options into `effortLevels`, while `probeClaudeCatalogViaCli` maps `supportedEffortLevels`. `EffortSlider` (`packages/web-ui/src/features/model-selector/EffortSlider.tsx`) renders only verified stops for the active model.
- **Route-Aware 3-Tier Child Continuation (`packages/daemon-server/src/orchestrator/managed-harness-reroute.ts`, `managed-harness-idle-pool.ts`, `managed-harness-continue.ts`)**: `continueManagedHarnessRun` live-steers running child runs (`steered`) or evaluates `evaluateContinuationPlan` over settled runs:
  1. **Pin-on-Healthy (`isRunRouteSourceHealthy`)**: Without routing overrides on a healthy source/AGY account, keep the pinned target instead of re-rolling routes or accounts.
  2. **Tier 1 `in_place_reuse` & Tier 2 `in_place_hot_switch`**: When an idle `ManagedHarnessIdlePool` handle matches `ManagedHarnessProcessIdentity` (`isSameProcessIdentity`), reuse the warm process in `0ms` (`in_place_reuse`) or apply `prepareIdleHandleForHotSwitch` (`updateSessionConfig` for model/effort changes without respawning, `in_place_hot_switch`), resetting `completionNotifiedAt` via `buildResumedInPlaceRunRecord`.
  3. **Tier 3 `cold_continue`**: On identity mismatch, pool eviction, or unhealthy route/account failover, evict any stale handle and spawn a replacement run under the same logical continuation flow (`buildPlannedColdSpawnInput`). `isSameIsolationDir` permits `resumeExternalSessionId` only when harness, `providerId`, and `geminiDir` match; across account, provider, or harness switches, strip unreadable `externalSessionId` and inject `buildCrossTargetHandoffPrompt` (`<previous_subagent_turn>`).
- **Main/Topic Harness-Switch Epoch Rotation (`thread-runtime-config.ts`, `epoch-rollover-helper.ts`)**: Switching harness on a main conversation or topic thread triggers `rotateMainEpochs` / `switchTopicEngines` (`reason: 'runtime_config_harness_switch'`) and `detectPreTurnRolloverReason` (`'harness_switch'`), closing the prior epoch cleanly, clearing stale `externalSessionId` bindings, and hydrating Turn 0 of the new harness from `<epoch_handoff>` (see [Shard 09](09-companion-distiller-rolling-epochs-and-peer-awareness.md)).

---

## 5. Implementation Seams & Contract Matrix

| Layer / Seam | Source File | Key Exported Symbols |
| :--- | :--- | :--- |
| **Smart Route Persistence & Dry-Run** | `packages/daemon-server/src/engines/smart-route-store.ts`, `smart-route-dry-run.ts`, `src/http/smart-routes-routes.ts` | `SmartRouteStore`, `evaluateSmartRouteDryRun`, `peekBestReadyAgyAccount`, `buildSmartRoutesRoutes` |
| **Route Scoring & Recoverable Errors** | `packages/daemon-server/src/engines/smart-route-resolver.ts`, `model-harness-router.ts` | `resolveSmartRouteTarget`, `describeSmartRouteSelectionReason`, `isRecoverableRoutingError`, `findNextRouteFailoverTarget` |
| **AGY Quota Pool & Allocation** | `packages/daemon-server/src/engines/agy-account-pool.ts`, `agy-account-allocation.ts`, `src/contracts-agy-accounts.ts` | `AgyAccountPool`, `inferAgyModelBucket`, `inferAgyAccountPlan`, `resolveQuotaWeightFactor`, `selectModelWeightedAccount` |
| **Usage Probing & Staggered Refresh** | `packages/daemon-server/src/engines/agy-account-usage.ts`, `agy-passive-quota.ts`, `agy-usage-refresher.ts`, `agy-usage-throttle.ts` | `probeAgyUsage`, `parseAgyQuotaExhaustedError`, `AgyUsageRefresher`, `shouldRefreshAgyUsage`, `AGY_BG_REFRESH_MIN_MS`, `AGY_BG_REFRESH_MAX_MS` |
| **Failover & 3-Tier Continuation** | `packages/daemon-server/src/orchestrator/agy-account-failover.ts`, `managed-harness-failover.ts`, `managed-route-failover.ts`, `managed-harness-continue.ts`, `managed-harness-reroute.ts`, `managed-harness-idle-pool.ts` | `classifyAgyAccountError`, `extractStandalonePseudoSuccessAgyError`, `nextManagedRouteSource`, `continueManagedHarnessRun`, `evaluateContinuationPlan`, `isRunRouteSourceHealthy`, `buildCrossTargetHandoffPrompt`, `buildResumedInPlaceRunRecord`, `ManagedHarnessIdlePool`, `prepareIdleHandleForHotSwitch` |

## 6. Verification

Run targeted verification:

```bash
npm --prefix packages/daemon-server run typecheck && node --test --test-timeout=60000 packages/daemon-server/tests/t32-*.test.ts packages/daemon-server/tests/t37-*.test.ts packages/daemon-server/tests/t190-*.test.ts
```
