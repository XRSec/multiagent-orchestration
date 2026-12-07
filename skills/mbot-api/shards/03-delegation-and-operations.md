---
doc_id: SKILL-MBOT-DELEGATION-OPERATIONS
status: CURRENT
version: 1.3.1
last_verified: 2026-12-07
language: en-US
---

# Shard 03: Delegation Playbooks, `@Aura` Boundary & Recovery

Parent router: [../SKILL.md](../SKILL.md). Operational decision matrix for external orchestrators (especially Gemini/Pi paired with **`@Aura`**) delegating tasks to MBot.

## 1. `@Aura` vs. MBot Mode Selection Matrix

| Task Shape | Recommended Mode | Rationale |
| :--- | :--- | :--- |
| Daily multi-file feature, refactor, or engineering sprint (default Tech Lead) | **Mode C `tools.mcp__mbot__mbot_dispatch_conversation`** targeting **`lead-orchestrator`** (`harness: "agy"`) | Parent runs on `agy` / `gemini-4-neon` (`high`), dispatches native AGY subagents (`invoke_subagent`) on `model: "flash"` — zero cold-start, lowest memory, full Web UI visibility (`origin: 'mcp'`, `distill_mode: 'off'`) |
| Multi-seam work needing external MCP control over child runs, `lo-scout` read-only CLI sandbox, `castor` MCP, or future Claude fallback | **Mode C `tools.mcp__mbot__mbot_dispatch_conversation`** targeting **`mtcode`** (`harness: "agy"`) | Parent runs on `agy` / `gemini-4-neon` (`high`), dispatches Broker-managed AGY child harnesses (`gemini-4-hydrogen`, `high`) tracked in `managed_harnesses` for individual `mbot_get_status` / `mbot_manage_harness` control |
| Autonomous multi-track sequential pipeline across dependent tracks | **Mode C `tools.mcp__mbot__mbot_dispatch_conversation`** targeting **`track-dispatcher`** (`harness: "agy"`) | Coordinates predecessor checks, parallel lanes, and `lo-gate` verification across tracks |
| External MCP-capable client (Pi/`@Aura`, Cursor, Claude, Codex) needing direct MBot tools | **Mode C** (`tools.mcp__mbot__*` in `@Aura` `codemode` or `POST /mcp` on `:4310/mcp`) | Auto-captures `clientInfo.name` / `X-MBot-Caller-Id`, exposes **7 static tools** with compact body-only `mbot_get_status` projection and unique short-prefix ID resolution, and defaults `distill_mode = 'off'` (`origin: 'mcp'`) |
| Atomic read-only recon (`lo-scout`), scoped edit (`lo-worker`), or zero-edit verification (`lo-gate`) | **Mode C `tools.mcp__mbot__mbot_spawn_harness` (`harness: "agy"` preferred) + `mbot_manage_harness`** or **Mode B `node:http` fallback** with `agentName` | Restart-resilient Broker execution with auto AGY agent materialization (`agy-child-materializer.ts`), `notifyOnComplete: true` Spawn-and-Wake, `45s` chunked re-entrant `wait`, `15s` duplicate-spawn protection, and read-only `lo-scout` CLI |
| Long-running background investigation or scheduled monitor | **Mode C/B (`wait: false`, `notifyOnComplete: true`)**, **Mode A (`keepAlive: true`)**, or **Routines (`/api/routines`, including `executionMode: "script"`)** | Executes inside detached `SessionRunnerBroker` processes or no-LLM script runners independent of Gemini tab or browser lifetime |
| Quick single-file read, small grep, or 1-line check (`< 2s`) | **`@Aura` directly** (`read`, `ffgrep`, `fffind`, `codemode`) without spawning MBot | Avoids harness startup overhead when direct inspection completes immediately |

## 2. Inspecting Progress, Blackboard & Workspace Files

Prefer `tools.mcp__mbot__*` inside `@Aura` `codemode` for status/blackboard inspection, and use `node:http` fallback for file/session routes:

| Access Path | Purpose |
| :--- | :--- |
| `tools.mcp__mbot__mbot_get_status` (Primary) | Compact body-only daemon, conversation, and run status (strips raw `meta.trajectory` / `toolCalls` / `thinkingBuffer`; supports unique short prefixes, `origin`/`status`/`limit`, `includeRaw`) |
| `tools.mcp__mbot__mbot_read_blackboard` (Primary) | Read active `G-*` / `W-*` / `S-*` / `U-*` digests and recent `E-*` entries (supports `conversationId` short prefix) |
| `tools.mcp__mbot__mbot_manage_harness` (Primary) | Wait (`timeoutMs`), steer (`text`), or abort Broker-managed runs using unique `runId` / `runIds` short prefixes |
| `GET /api/conversations/:id/blackboard` & `/entries` (Fallback) | Page through distilled blackboard entries (`?limit=20&beforeSeq=<n>`) over `node:http` |
| `GET /api/conversations/:id/sessions` (Fallback) | Resolve logical conversation to physical harness `externalSessionId` records |
| `GET /api/files/read?path=<path>&cwd=<cwd>` & `/search` (Fallback) | Read or search workspace files (supports exact path plus lazy suffix/basename disambiguation) |

### Read-Only Body-Only Task Review CLI (`tools/mbot-task-reader/cli.mjs`)

For progressive-disclosure review (`31x` noise stripping) of MBot conversations, managed harness outputs, and blackboard events without flooding context with raw `tool_calls_json` or `meta_json`:

```bash
node tools/mbot-task-reader/cli.mjs <command> [target] [options]
# Commands:
#   stats                                         DB signal-vs-noise compression summary
#   index [--origin all|human|mcp|api|legacy] [--non-empty] [--query <str>] [--offset 0] [--limit 30]
#   replies <convIdPrefix> [--role partner|user|all] [--max-chars 2000] [--offset 0] [--limit 20]
#   runs <convIdPrefix> [--status all|completed|failed|aborted|running] [--limit 40]
#   run-body <runIdPrefix> [--max-chars 2200] [--include-files]
#   failures [--limit 25]
#   events [--kind all|pass|dispatch] [--track <str>] [--limit 40]
# Global flags: --db <path>  --events <path>  --json  --help
```

## 3. `@Aura` & Daemon Recovery Runbook

1. **If `tools.mcp__mbot__*` is absent in `@Aura` `codemode`**: Verify `~/.pi/agent/mcp.json` registers `mcpServers.mbot` (`http://127.0.0.1:4310/mcp` with `headers["X-MBot-Caller-Id"]`), or seamlessly fall back to `tools.bash` + `node:http` (`{ host: '127.0.0.1', port: 4310, headers: { Host: '127.0.0.1:4310' } }`).
2. **If `@Aura` MCP tool is absent on Gemini**: Stop and ask the user to connect or mention `@Aura`; Gemini cannot reach `127.0.0.1:4310` without Aura's `codemode` bridge.
3. **If `PERMISSION_DENIED: This website is inaccessible`**: Switch to `tools.mcp__mbot__*` in `codemode`, or remove raw loopback HTTP URL literals (scheme + `127.0.0.1:4310`) from shell commands/tool payloads and use Node `node:http` `http.request({ host: '127.0.0.1', port: 4310, ... })`.
4. **If `ECONNREFUSED`**:
   - Retry once after 3 seconds (`node --watch` hot-reload usually recovers in 2 to 5 seconds).
   - If still offline and `<workspaceRoot>` contains `packages/daemon-server`, inform the user or start the daemon from `<workspaceRoot>` (`npm run start:daemon`, NEVER from a subdirectory without `--workspace`).
5. **If `403 FORBIDDEN_HOST`**: Ensure every `http.request` passes header `Host: 127.0.0.1:4310`.
6. **If Partner Missing**: Call `POST /api/partners/reload` (via `node:http` fallback) and re-check `tools.mcp__mbot__mbot_list_partners` / `GET /api/partners`.
7. **If `wait` Disconnects or Run Still Active**: Never spawn duplicate writers on overlapping `OWNED_PATHS`. `wait_harness` / `mbot_manage_harness({ action: 'wait' })` uses `45_000ms` chunks (under `65_000ms` default `mbot-runtime` `codemode` timeout) and is idempotent/re-entrant — re-call `wait` or inspect `mbot_get_status` first, and note that identical `(parentConversationId, parentThreadId, harness, role, normalizedTitle)` spawns are deduplicated within `15s`.

## 4. Safety & Hygiene Rules

- **Never Commit Without Explicit User Approval**: Delegated briefs MUST forbid `git commit`, `git reset`, and `rm -rf` unless the user explicitly requested them.
- **Disjoint Parallel Ownership**: When spawning multiple Mode B runs in parallel, assign strictly disjoint `OWNED_PATHS` to each run and require a fresh `lo-gate` run for fan-in verification.
- **Verbatim User Intent**: Embed the user's core objective verbatim in every dispatched prompt because child harnesses have zero access to the caller's Gemini chat history.
