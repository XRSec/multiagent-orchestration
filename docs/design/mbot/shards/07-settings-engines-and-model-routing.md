---
doc_id: DOCS-DESIGN-MBOT-ENGINES-ROUTING
status: CURRENT
version: 2.0.0
last_verified: 2026-12-20
language: en-US
---

# Shard 07: Settings Hub, Engines, Model Catalog & Runtime Routing

Parent router: [../INDEX.md](../INDEX.md). Governs Workbench Settings, Partner CRUD, Single-Port SPA hosting, Engines/Credentials/Catalog discovery, Partner Runtime Defaults, and Live Conversation/Topic Runtime Overrides across `@multiagent/agent-bridge`, `@multiagent/daemon-server`, and `@multiagent/web-ui`. For composite **Smart Routes (`route:<id>`)**, **AGY multi-account quota pooling**, **auto-failover**, and **cross-harness `/continue`**, see [Shard 11](11-smart-routes-agy-pool-and-failover.md).

---

## 1. Workbench Settings, Writable Partner CRUD & Single-Port Static SPA

1. **Global Settings Store (`packages/daemon-server/src/settings/settings-store.ts`)**: `WorkbenchSettingsStore` persists `defaultCwd`, `permissionPolicy` (`ask | auto-allow`), `defaultHarness` (`agy | claude-code`), `defaultStartupModel`, `defaultAuxModel`, `defaultPassiveModels`, `contextRollover` (`claudeProfile`), `remoteAccess`, and `sidebarShortcuts` atomically to `.mbot/settings.json` via `GET /api/settings` and `PUT /api/settings` (`UpdateWorkbenchSettingsInputSchema`).
2. **Writable Partner CRUD (`packages/daemon-server/src/orchestrator/partner-crud-service.ts`)**: `PartnerCrudService` backs `GET /api/partners/:id/detail`, `POST /api/partners`, `PUT /api/partners/:id`, and `DELETE /api/partners/:id` (`UpsertPartnerInputSchema`), compiling `manifest.json`, `SOUL.md`, and `mcp.json` while keeping built-in defaults protected.
3. **Single-Port Static SPA Hosting (`packages/daemon-server/src/http/static-ui-handler.ts`)**: `createStaticUiHandler` serves built `packages/web-ui/dist` assets and SPA history fallbacks on daemon port `:4310` while keeping `/api/*` JSON `404` responses strictly isolated.

---

## 2. Engines Discovery, Credential Import & Zero-Turn Model Catalog

All backend engine services live under `packages/daemon-server/src/engines/` (`EngineService`, `AgyAccountPool`, `AgyUsageRefresher`) and expose REST routes via `buildEnginesModelsAndRuntimeRoutes` (`src/http/engines-models-routes.ts`), `buildAgyAccountsRoutes` (`src/http/agy-accounts-routes.ts`), and `buildSmartRoutesRoutes` (`src/http/smart-routes-routes.ts`):

| Endpoint Surface | Implementation & Contract | Security & Lock-Free Invariants |
| :--- | :--- | :--- |
| `GET / PUT /api/engines/status` | `EngineService.getEnginesStatus` / `updateEnginePaths` (`resolveEngineBinary`, `probeEngineVersion`) | Probes `agy` & `claude` binary paths, identity, and usage (`STATUS_CACHE_TTL_MS = 15_000`); persists custom `agyCustomPath` / `claudeCustomPath` |
| `/api/engines/antigravity/accounts*` | `buildAgyAccountsRoutes` -> `AgyAccountPool` (`agy-account-pool.ts`, `agy-account-import.ts`, `agy-isolated-auth.ts`) | Multi-account isolated `<stateDir>/engines/antigravity/accounts/<id>` directories, browser/headless OAuth login, token batch import, plan weights, and `refresh-usage` |
| `POST /api/engines/antigravity/import-token` | `parseAntigravityImportToken` + `importAntigravityTokenWithRollback` (`agy-token-import.ts`) | Validates OAuth refresh tokens via zero-turn ACP handshake (`verifyAntigravityTokenViaAcp`) with atomic `0o600` write and rollback on failure |
| `GET / POST /api/engines/claude/*` | `scanLocalClaudeProviders` (`claude-provider-import.ts`) + `parseClaudeEnvOrJsonSnippet` | Reads `~/.claude/settings.json` and `~/.cc-switch/cc-switch.db` via lock-free `COPYFILE_FICLONE` snapshots (`withReadOnlySqliteSnapshot`); surfaces masked previews |
| `GET /api/models/catalog` | `buildModelsCatalog` (`model-catalog.ts`, `claude-model-catalog.ts`) + `selectAgyCatalogProbeAccounts` | Zero-turn `agy acp` `session/new` + per-model `session/set_config_option` probe for verified `effortLevels` (`CATALOG_CACHE_TTL_MS = 60_000`); `sortCatalogModels` orders AGY before Claude and direct models before `Orchestrator` models |
| `/api/models/routes*` & `dry-run` | `SmartRouteStore` (`smart-route-store.ts`) + `evaluateSmartRouteDryRun` | Persists composite `route:<id>` chains and evaluates read-only dry-runs (see [Shard 11](11-smart-routes-agy-pool-and-failover.md)) |

---

## 3. Partner Defaults, Dual-Mode Sessions & Live Runtime Overrides

1. **Partner Runtime Defaults (`PartnerManifestSchema` in `packages/agent-bridge/src/contracts.ts`)**: Partners declare optional `defaultHarness`, `defaultModel`, `harnessModels`, `passiveModels`, `defaultEffort` (`minimal | low | medium | high | xhigh | max`), `ultracode`, `fallbackModels`, `defaultPermissionMode` (`default | accept-edits | auto | bypass`), plus `mainAgent` and `subagent` flags.
2. **Dual-Mode Sessions & Broker `session.configure`**: `OpenPartnerSessionRequest` supports `sessionMode: 'main-agent' | 'custom-partner'`, `binaryPathOverride`, `extraEnv`, `effortLevel`, `ultracode`, and `permissionMode`. `HarnessSessionHandle.updateSessionConfig` propagates `SessionRuntimeConfigPatch` live across `SessionRunnerBrokerServer` (`session.configure` RPC in `broker-server.ts` / `session-handle.ts`).
3. **Harness Config Synchronization**:
   - `ClaudeCodeHarnessAdapter` (`claude-session-handle.ts`, `claude-session-helpers.ts`): Injects startup `--settings` JSON (`{ ultracode: true, effortLevel }`) and runtime `apply_flag_settings` via `buildClaudeFlagSettingsPatch`, preserving `ultracode: true` whenever `effortLevel` updates while `ultracode === true` and clamping `minimal -> low` (`clampEffortForClaude`).
   - `AgyHarnessAdapter` (`agy-session-helpers.ts`): `syncAgySessionConfig` maps 4-tier `permissionMode` (`bypass -> auto` via `mapPermissionModeToAgyWire`) and `thought_level` / `model` via `session/set_config_option` (falling back to `session/set_mode` / `session/set_model`).
4. **Conversation & Topic Runtime Overrides (`conversation-runtime-helpers.ts`, `thread-runtime-config.ts`)**: `PATCH /api/conversations/:id/runtime-config` and `PATCH /api/conversations/:id/threads/:threadId/runtime-config` accept nullable `modelOverride` (direct model or `route:<id>`), `effortLevel`, `ultracode`, `permissionMode`, `harness`, and `agentMode`. When `harness` switches, `rotateMainEpochs` / `switchTopicEngines` rotates the active epoch cleanly ([Shard 11](11-smart-routes-agy-pool-and-failover.md)).

---

## 4. Web UI Settings Hub & `UnifiedModelSelector`

1. **Settings Hub (`packages/web-ui/src/features/settings/SettingsView.tsx`)**: Consolidates `GeneralSettingsSection`, `DaemonSettingsSection` (live connection state, reconnect, and 2-switch quit-persistence toggles), `EnginesSettingsSection` (`AgyAccountsSection`, `SmartRoutesSection`, `TokenImportPanels`, `ModelsCatalogTable`), `UsageSettingsSection`, `PartnersView`, `InlineSessionImportSection`, and `RoutinesView`.
2. **Unified Selector (`packages/web-ui/src/features/model-selector/UnifiedModelSelector.tsx`)**: Surfaces Smart Routes (`route:<id>`), direct-first grouped models, capability-verified `EffortSlider` stops, `FooterUltracodeToggle`, `PermissionModeList`, and default/inherit reset across `HeroComposer`, `ComposerBar`, `RightSidebarBtwTab`, and `PartnerEditorDrawer`.

---

## 5. Verification

Run targeted verification:

```bash
npm --prefix packages/daemon-server run typecheck && node --test --test-timeout=60000 packages/daemon-server/tests/phase5-*.test.ts packages/daemon-server/tests/t190-*.test.ts
```
