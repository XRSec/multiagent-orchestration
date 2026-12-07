# @multiagent/agent-bridge

Phase 1 engine-decoupled runtime core for **MBot**, providing Folder-per-Partner compilation, loopback MCP lifecycle warmup, ACP tool-event normalization, harness adapters (**AGY** primary, **Claude Code** secondary), detached daemon replay, and Orca-style delegation queues on Node `>=22.18.0` (`erasableSyntaxOnly: true`).

## Module Map

| Path | Key Exports & Responsibility |
| :--- | :--- |
| [src/contracts.ts](src/contracts.ts) | Frozen Zod schemas (`PartnerManifestSchema`, `PartnerMcpConfigSchema`, `AgentsRegistryConfigSchema`, `NormalizedToolCallSchema`) and runtime interfaces |
| [src/compiler/](src/compiler/) | `loadPartnerSourceBundle`, `resolvePartnerRuntimeSnapshot`, `hasRuntimeEpochDrifted`, `createDefaultBuiltInArtifact`, `mapNativeToolName`, `mapNativeToolsForHarness`, `AgyPartnerCompiler`, `ClaudeCodePartnerCompiler`, `createPartnerCompiler` |
| [src/gateway/](src/gateway/) | `DefaultMcpLifecycleManager` (loopback HTTP warmup) and `AgyToolEventNormalizer` + `McpToolResultBucket` |
| [src/harness/](src/harness/) | `createStdioAcpTransport`, `buildAgyAcpSpawnArgs`, `AcpPermissionGate`, `AgyHarnessAdapter`, `buildClaudeCodeSpawnArgs`, `createStdioClaudeTransport`, `ClaudeCodeHarnessAdapter` |
| [src/broker/](src/broker/) | `SessionRunnerBrokerServer`, `SessionRunnerBrokerClient`, `ensureSessionRunnerBroker`, `BrokerSessionHandle`, `ManagedBrokerSession`, `resolveBrokerPaths` |
| [src/daemon/](src/daemon/) | `DaemonSessionSupervisor` (`respondPermission`) and `SessionEventReplayLog` (`seq` + `afterSeq` reconnect replay) |
| [src/orchestration/](src/orchestration/) | `PartnerOrchestrationHub` FIFO `queue` / `steer` delegation and interrupt receipts |
| [src/index.ts](src/index.ts) | Package barrel and `createPartnerBridgeRuntime` integrated factory |

## Folder-per-Partner Bundle Layout

Each partner lives under `partners/<partner-id>/` with least-privilege declarations compiled to `<projectRoot>/.agents/`:

- `manifest.json`: `PartnerManifest` (`inheritCustomizations: false`, allowlisted `nativeTools` / `skills` / `mcpServers`, `ModelTier`, optional `harnessModels`, plus Phase 6B defaults `defaultHarness`, `defaultModel`, `defaultEffort`, `ultracode`, `fallbackModels`, `defaultPermissionMode`, `mainAgent`, `subagent`).
- `SOUL.md`: Pure system prompt body compiled verbatim without `systemPrompt.append`.
- `mcp.json`: Private HTTP/stdio MCP specs (`PartnerMcpConfig`); auth headers stay in memory and are never written to frontmatter.
- `skills/<skill-id>/SKILL.md`: Private skills mounted via relative paths for AGY and bundled into `.claude-plugin/plugin.json` (`compiledPluginDir`) for Claude Code `--plugin-dir` isolation alongside shared library skills.

## Wire Invariants (`agy 1.5.22` & Claude Code)

1. **AGY Root Flags, `--app-data-dir`, & `default-agy`**: `buildAgyAcpSpawnArgs` places BOTH `--settings '{"useG1Credits":false}'` and `--model <slug>` (`harnessModels.agy`) BEFORE the `acp` subcommand, places `--app-data-dir <dir>` AFTER `acp`, omits `--agent` when `useDefaultAgent: true` (`default-agy`), and forbids `--gemini-dir`. Keep YAML frontmatter `model` within `ModelTier`, supplemented by non-blocking `session/set_model`. `resolvePartnerRuntimeSnapshot` maps `manifest.nativeTools` via `mapNativeToolName` / `mapNativeToolsForHarness` (`src/compiler/tool-name-mapper.ts`), auto-appending `Skill` for `claude-code` when skills are granted.
2. **Claude Code Stdio, Plugin Isolation & Live `Ultracode` Config**: `buildClaudeCodeSpawnArgs` (`claude-code-stdio-transport.ts`) enforces `-p --output-format stream-json --input-format stream-json --include-partial-messages --strict-mcp-config --setting-sources "" --permission-prompt-tool=stdio --system-prompt <SOUL>`, serialized `--mcp-config`, `--tools`, `--plugin-dir` (`artifact.compiledPluginDir` containing `.claude-plugin/plugin.json`), startup `--settings` JSON (`{ ultracode: true, effortLevel }` with `clampEffortForClaude` mapping `minimal -> low`), and optional `--model` / `--resume` (rejecting append/override flags). Runtime `updateSessionConfig` (`claude-session-handle.ts`) dispatches `apply_flag_settings` via `buildClaudeFlagSettingsPatch` (`claude-session-helpers.ts`), co-preserving `{ effortLevel, ultracode: true }` whenever `ultracode === true`.
3. **MCP Warmup & Tool Normalization**: Warm loopback HTTP MCP endpoints via `DefaultMcpLifecycleManager` before `session/new`; normalize `call_mcp_tool` / `mcp_<server>_<tool>` via `AgyToolEventNormalizer` and `mcp__<server>__<tool>` via `parseClaudeToolIdentity`, backfilling outputs from `McpToolResultBucket`.
4. **Permissions, Keychain Retry, Broker Survival, Dual-Mode & Concurrent Steer**: `AgyHarnessAdapter` retries transient `-32000` (`Authentication required`) RPC errors (`authRetryDelaysMs`) and syncs 4-tier `permissionMode` + `thought_level` via `syncAgySessionConfig` (`agy-session-helpers.ts`). `OpenPartnerSessionRequest` supports `sessionMode` (`'main-agent' | 'custom-partner'`), `binaryPathOverride`, and `extraEnv`. Both adapters emit replayable permission events, support concurrent active-turn `steer()`, and preserve `session/resume` -> `session/load` or `--resume` plus live `session.configure` RPC inside detached `SessionRunnerBrokerServer` processes.

## Verification

```bash
npm --prefix packages/agent-bridge run verify
```
