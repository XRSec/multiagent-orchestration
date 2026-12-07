---
doc_id: DOCS-DESIGN-MBOT-ENGINES-ROUTING
status: CURRENT
version: 1.0.0
last_verified: 2026-12-03
language: en-US
---

# Shard 07: Settings Hub, Engines, Model Catalog & Runtime Routing

Parent router: [../INDEX.md](../INDEX.md). Governs Phase 5 Settings/Partner CRUD/Static SPA, Phase 6A Engines/Credentials/Catalog, Phase 6B Partner Defaults/Dual-Mode/`UnifiedModelSelector`/`Ultracode`, and Universal Conversation Runtime Overrides across `@multiagent/agent-bridge`, `@multiagent/daemon-server`, and `@multiagent/web-ui`.

## 1. Workbench Settings, Writable Partner CRUD & Single-Port Static SPA

1. **Global Settings Store ([../../../../packages/daemon-server/src/settings/settings-store.ts](../../../../packages/daemon-server/src/settings/settings-store.ts))**: `WorkbenchSettingsStore` persists `defaultCwd`, `permissionPolicy` (`ask | auto-allow`), `defaultHarness` (`agy | claude-code`), and `sidebarShortcuts` (`partners`, `importSession`, `routines`) atomically to `.mbot/settings.json` via `GET /api/settings` and `PUT /api/settings` (`UpdateWorkbenchSettingsInputSchema`).
2. **Writable Partner CRUD ([../../../../packages/daemon-server/src/orchestrator/partner-crud-service.ts](../../../../packages/daemon-server/src/orchestrator/partner-crud-service.ts))**: `PartnerCrudService` backs `GET /api/partners/:id/detail`, `POST /api/partners`, `PUT /api/partners/:id`, and `DELETE /api/partners/:id` (`UpsertPartnerInputSchema`), compiling `manifest.json`, `SOUL.md`, and `mcp.json` while keeping built-in `default-agy` and `default-claude` partners read-only (`403` / protected).
3. **Single-Port Static SPA Hosting ([../../../../packages/daemon-server/src/http/static-ui-handler.ts](../../../../packages/daemon-server/src/http/static-ui-handler.ts))**: `createStaticUiHandler` serves built `packages/web-ui/dist` assets and SPA history fallbacks on daemon port `:4310` while keeping `/api/*` JSON `404` responses strictly isolated.

## 2. Engines Discovery, Credential Import & Zero-Turn Model Catalog

All Phase 6A backend services live under [../../../../packages/daemon-server/src/engines/](../../../../packages/daemon-server/src/engines/) (`EngineService`) and expose REST routes via `buildEnginesModelsAndRuntimeRoutes` (`src/http/engines-models-routes.ts`):

| Endpoint | Implementation & Contract | Security & Lock-Free Invariants |
| :--- | :--- | :--- |
| `GET /api/engines/status` | `EngineService.getEnginesStatus` (`resolveEngineBinary`, `probeEngineVersion`, `readAgyLocalIdentity`, `probeAgyUsage`) | Probes `agy` & `claude` binary paths, email, subscription tier, and `agy usage --json` `5h`/`weekly` quota buckets (`STATUS_CACHE_TTL_MS = 15_000`) |
| `PUT /api/engines/status` | `EngineService.updateEnginePaths` (`UpdateEnginePathsInputSchema`, `EngineConfigStore`) | Persists custom `agyCustomPath` / `claudeCustomPath` binary overrides |
| `POST /api/engines/antigravity/import-token` | `parseAntigravityImportToken` + `importAntigravityTokenWithRollback` (`agy-token-import.ts`) | Accepts full JSON or bare `refresh_token`, writes `~/.gemini/antigravity-cli/antigravity-oauth-token` atomically at `0o600`, validates via zero-turn ACP handshake (`verifyAntigravityTokenViaAcp`), and restores prior token bytes on failure |
| `POST /api/engines/antigravity/reset-auth` | `EngineService.resetAntigravityAuth` | Clears imported Antigravity override token and invalidates caches |
| `GET /api/engines/claude/local-providers` | `scanLocalClaudeProviders` (`claude-provider-import.ts`) | Reads `~/.claude/settings.json` and `~/.cc-switch/cc-switch.db` via read-only `withReadOnlySqliteSnapshot` (`COPYFILE_FICLONE`) without acquiring external locks |
| `POST /api/engines/claude/import-config` | `parseClaudeEnvOrJsonSnippet` + `resolveLocalClaudeProviderById` | Imports shell/JSON snippets (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`) or local provider presets and surfaces masked previews |
| `GET /api/models/catalog` | `buildModelsCatalog` + `probeAgyCatalogViaAcp` + `sortCatalogModels` (`model-catalog.ts`) | Zero-turn discovery (never sends `session/prompt`); `sortCatalogModels` orders AGY before Claude and direct models (`isOrchestrator === false`) before `Orchestrator` models (`CATALOG_CACHE_TTL_MS = 60_000`) |

## 3. Partner Defaults, Dual-Mode Sessions & Live Runtime Overrides

1. **Partner Runtime Defaults (`PartnerManifestSchema` in `packages/agent-bridge/src/contracts.ts`)**: Partners declare optional `defaultHarness`, `defaultModel`, `defaultEffort` (`minimal | low | medium | high | xhigh | max`), `ultracode`, `fallbackModels`, `defaultPermissionMode` (`default | accept-edits | auto | bypass`), plus boolean `mainAgent` and `subagent`.
2. **Dual-Mode Sessions & Broker `session.configure`**: `OpenPartnerSessionRequest` supports `sessionMode: 'main-agent' | 'custom-partner'`, `binaryPathOverride`, `extraEnv`, `effortLevel`, `ultracode`, and `permissionMode`. `HarnessSessionHandle.updateSessionConfig` propagates `SessionRuntimeConfigPatch` live across `SessionRunnerBrokerServer` (`session.configure` RPC in `broker-server.ts` / `session-handle.ts`).
3. **Harness Config Synchronization**:
   - `ClaudeCodeHarnessAdapter` (`claude-session-handle.ts`, `claude-session-helpers.ts`): Injects startup `--settings` JSON (`{ ultracode: true, effortLevel }`) and runtime `apply_flag_settings` via `buildClaudeFlagSettingsPatch`, co-preserving `ultracode: true` whenever `effortLevel` changes while `ultracode === true` and clamping `minimal -> low` via `clampEffortForClaude`.
   - `AgyHarnessAdapter` (`agy-session-helpers.ts`): `syncAgySessionConfig` maps 4-tier `permissionMode` (`bypass -> auto` via `mapPermissionModeToAgyWire`) and `thought_level` / `model` via `session/set_config_option` (falling back to `session/set_mode` / `session/set_model`).
4. **Universal Conversation Runtime Overrides (`conversation-coordinator.ts`, `conversation-runtime-helpers.ts`)**: `PATCH /api/conversations/:id/runtime` and `PATCH /api/conversations/:id/runtime-config` accept nullable `modelOverride`, `effortLevel`, `ultracode`, `permissionMode`, `harness`, and `agentMode` (`UpdateConversationRuntimeConfigInputSchema`) across both Main Agent and Custom Partner sessions, updating active pooled sessions via `PartnerSessionPool.updateConversationRuntimeConfig`.

## 4. Web UI Settings Hub & `UnifiedModelSelector`

1. **Decluttered Sidebar & Settings Hub (`SettingsView`, `SidebarFooterBar`)**: `SidebarFooterBar` (`src/features/sidebar/SidebarFooterBar.tsx`) consolidates theme, collapse, and Settings entry with health alert dot; `SettingsView` (`src/features/settings/SettingsView.tsx`) mounts `GeneralSettingsSection` (with inline `DaemonBrokerDiagnosticsPanel`), `EnginesSettingsSection` (`TokenImportPanels` using `parseAntigravityImportToken` / `parseClaudeEnvSnippet` live preview + `ModelsCatalogTable`), `PartnersView`, `InlineSessionImportSection`, and `RoutinesView`.
2. **Cindy-Style `UnifiedModelSelector` (`src/features/model-selector/`)**: `UnifiedModelSelector` combines direct-first grouped model rows, trailing `(Engine + Effort + Status)` badges, `EffortSlider`, `Ultracode` toggle, and default/inherit reset across `HeroComposer`, `ComposerBar`, and `PartnerEditorDrawer` (`PartnerRuntimeSection` + `SOUL.md` code editor + collapsible `Epoch SHA-256`).

## 5. Verification

Run `npm --prefix packages/agent-bridge run verify`, `npm --prefix packages/daemon-server run verify`, and `npm --prefix packages/web-ui run verify`.
