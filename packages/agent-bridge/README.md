# @multiagent/agent-bridge

Engine-decoupled runtime core for **MBot** on Node `>=22.18.0` (`erasableSyntaxOnly: true`). Provides Compute-Lease Folder-per-Partner compilation, the static `mbot-runtime` `mbot_codemode` Meta-MCP sandbox, loopback MCP warmup, ACP/stdio harness adapters (**Antigravity `agy`** and **Claude Code `claude-code`**), detached `SessionRunnerBroker` process survival, and Orca-style delegation queues.

## Module Map

| Path | Key Exports & Responsibility |
| :--- | :--- |
| [src/contracts.ts](src/contracts.ts) | Frozen Zod schemas (`PartnerManifestSchema`, `SessionLeasePolicy`, `evaluateSessionLease`, `NormalizedToolCallSchema`) plus [contracts-lease.ts](src/contracts-lease.ts), [contracts-launch.ts](src/contracts-launch.ts), [contracts-avatar.ts](src/contracts-avatar.ts), and [contracts-agy-1528.ts](src/contracts-agy-1528.ts) |
| [src/compiler/](src/compiler/) | `loadPartnerSourceBundle`, `resolvePartnerRuntimeSnapshot`, `hasRuntimeEpochDrifted`, `PROMPT_CACHE_BOUNDARY`, `mapNativeToolName`, `mapNativeToolsForHarness`, `AgyPartnerCompiler`, `ClaudeCodePartnerCompiler`, and compute-lease isolation (`compute-lease.ts`) |
| [src/codemode/](src/codemode/) | Static `mbot-runtime` Meta-MCP (`MbotRuntimeMcpServer`, `MBOT_RUNTIME_TOOL_NAME = 'mbot_codemode'`, `MBOT_CODEMODE_TOOL_DESCRIPTOR`, `executeCodemode` VM sandbox, `DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS = 65_000`) |
| [src/gateway/](src/gateway/) | `DefaultMcpLifecycleManager` (pre-`session/new` loopback HTTP warmup) and `AgyToolEventNormalizer` + `McpToolResultBucket` |
| [src/harness/](src/harness/) | `AgyHarnessAdapter` (`buildAgyAcpSpawnArgs`, `AcpPermissionGate`, `syncAgySessionConfig`, `-32000` auth retries, `agy-acp-fork.ts`), `ClaudeCodeHarnessAdapter` (`buildClaudeCodeSpawnArgs`, `ClaudeSessionHandle`, `buildClaudeFlagSettingsPatch`, `clampEffortForClaude`), and `turn-stall-watchdog.ts` |
| [src/broker/](src/broker/) | Detached `SessionRunnerBrokerServer`, `SessionRunnerBrokerClient`, `ensureSessionRunnerBroker`, `BrokerSessionHandle`, `ManagedBrokerSession`, and `.mbot/broker.json` IPC surviving daemon restarts |
| [src/daemon/](src/daemon/) | `DaemonSessionSupervisor` (`respondPermission`) and `SessionEventReplayLog` (`seq` + `afterSeq` reconnect replay) |
| [src/orchestration/](src/orchestration/) | `PartnerOrchestrationHub` FIFO `queue` / `steer` delegation and interrupt receipts |
| [src/index.ts](src/index.ts) | Package barrel and `createPartnerBridgeRuntime` integrated factory |

## Folder-per-Partner & Compute-Lease Isolation

Each partner lives under `partners/<partner-id>/` (`manifest.json`, verbatim `SOUL.md`, private `mcp.json`, private `skills/<id>/SKILL.md`) and compiles to `<projectRoot>/.agents/` and `.bridge/compiled-partners/`:

- **Zero Host Bleed (`compute-lease.ts`)**: Compiled sessions never inherit ambient host skills, plugins, or `~/.claude/CLAUDE.md`. `AgyPartnerCompiler` enforces `inheritCustomizations: false` and mounts `mbot-runtime` as YAML-object `mcpServers: [{ name }]`; `ClaudeCodePartnerCompiler` bundles skills into `.claude-plugin/plugin.json` (`compiledPluginDir`) with `--setting-sources ""` and `--strict-mcp-config`.
- **Byte-0 Immutability (`prompt-cache-boundary.ts`)**: Static `SOUL.md`, pinned core skills, the 5-line blackboard contract, and the single static `mbot_codemode` tool schema stay before `PROMPT_CACHE_BOUNDARY`; dynamic rosters, project instructions, memory tails, and net-new `E-<seq>` deltas append strictly after it.
- **Bidirectional Tool Mapping (`tool-name-mapper.ts`)**: `mapNativeToolName` and `mapNativeToolsForHarness` translate `manifest.nativeTools` between `agy` and `claude-code`, auto-attaching `Skill` on `claude-code` when skills are granted.

## Static `mbot-runtime` `mbot_codemode` Meta-MCP

All dynamic platform extensions execute inside the isolated `executeCodemode` sandbox (`tools.*`) so Byte-0 root tool schemas never mutate mid-conversation:

- **Skills & Upstream MCPs**: `list_skills`, `load_skill`, `search_tools`, `describe_namespace`, `call_mcp`
- **Blackboard & Peer Awareness**: `board_page`, `board_search`, `board_raw`, `peer_activity`
- **Broker Child Harnesses & Dispatch**: `spawn_harness`, `wait_harness`, `list_harnesses`, `read_harness`, `steer_harness`, `abort_harness`, `dispatch_*`, `workflow_*`
- **Scoped Read-Only & Curation**: `run_readonly_cmd` (`readonly-cli.ts` shell-free `execFile` confined to `workspaceRoot`) and session-bound `curation_*` tools for `memory-curator`

## Harness Wire Invariants (`agy` & `claude-code`)

1. **Antigravity (`agy` ACP)**: `buildAgyAcpSpawnArgs` places `--settings '{"useG1Credits":false}'` and `--model <slug>` **before** `acp`, places `--app-data-dir <dir>` **after** `acp`, omits `--agent` for `default-agy`, and forbids `--gemini-dir`. `AgyHarnessAdapter` retries transient `-32000` Keychain errors, tries `session/resume -> session/load`, dispatches concurrent `steer()` via `#pendingPromptCount`, and supports `agy-acp-fork.ts` native session forks.
2. **Claude Code (`claude-code` Stdio)**: `buildClaudeCodeSpawnArgs` enforces `-p --output-format stream-json --input-format stream-json --include-partial-messages --strict-mcp-config --setting-sources "" --permission-prompt-tool=stdio --system-prompt <SOUL>` plus `--tools`, `--plugin-dir`, `--mcp-config`, and startup `--settings`. As of T192, `ClaudeSessionHandle` settles one terminal result per active turn (including injected steers) with optional `progressText`/`finalText`, and patches `effortLevel` + `ultracode` live via `apply_flag_settings`.
3. **Detached `SessionRunnerBroker`**: `SessionRunnerBrokerServer` persists `.mbot/broker.json`, preserves running child processes across daemon hot restarts, and relays `session.configure` RPC + `seq`/`afterSeq` events.

## Verification

Run package-local typecheck and unit tests from the repository root:

```bash
npm --prefix packages/agent-bridge run typecheck
npm --prefix packages/agent-bridge run test
npm --prefix packages/agent-bridge run verify
```

### Key Runtime Contracts

- **Node & TypeScript**: ESM modules targeting Node `>=22.18.0` with `erasableSyntaxOnly: true` (no TypeScript `enum` or constructor parameter properties).
- **Zero Dynamic Root Tool Drift**: All partner skill discovery, MCP calls, blackboard reads, and subagent orchestration remain behind `mbot-runtime`'s static `mbot_codemode` schema.
