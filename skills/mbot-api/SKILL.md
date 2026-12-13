---
name: mbot-api
description: "Pair with @Aura (direct tools.mcp__mbot__* in codemode primary, node:http via tools.bash fallback) on Gemini/Pi to invoke the local MBot multi-agent daemon (127.0.0.1:4310): list partners, discover local Claude/AGY agents, dispatch conversations, manage Broker-hosted child harnesses, read blackboards, and approve permissions. Use whenever delegating coding, repo recon, multi-step engineering, or local harness tasks to MBot instead of doing all work in-chat."
last_verified: 2026-12-13
---

# MBot API Skill (`mbot-api`)

Micro-kernel skill router for delegating local engineering work to the MBot daemon (`@multiagent/daemon-server`) and its persistent `SessionRunnerBroker` harnesses (`claude-code` and `agy`). On Gemini/Pi, pair this skill with **`@Aura`** (`codemode` -> primary zero-hop **`tools.mcp__mbot__*`**, with `node:http` via `tools.bash` as fallback).

## Tree Topology

```text
skills/mbot-api/
├── SKILL.md
└── shards/
    ├── 01-api-invocation.md
    ├── 02-partners-and-agents-discovery.md
    └── 03-delegation-and-operations.md
```

## Gemini + `@Aura` Pairing & Transport Priority

1. **Primary Zero-Hop Path (`tools.mcp__mbot__*` inside `@Aura` `codemode`)**: When Pi 1.7.0 / `@Aura` has `mcpServers.mbot` configured in `~/.pi/agent/mcp.json` (`http://127.0.0.1:4310/mcp` with `headers["X-MBot-Caller-Id"]`), invoke the 7 static MCP tools directly inside `codemode`:
   - `tools.mcp__mbot__mbot_list_partners`
   - `tools.mcp__mbot__mbot_dispatch_conversation`
   - `tools.mcp__mbot__mbot_spawn_harness`
   - `tools.mcp__mbot__mbot_get_status`
   - `tools.mcp__mbot__mbot_read_blackboard`
   - `tools.mcp__mbot__mbot_manage_harness`
   - `tools.mcp__mbot__mbot_respond_permission`
   Zero shell hop, automatic `origin: 'mcp'` (`distill_mode: 'off'`), compact body-only projection by default, and unique short-prefix `conversationId` / `runId` resolution.
2. **Fallback Path (`node:http` via `tools.bash`)**: When `tools.mcp__mbot__*` is unavailable in `codemode`, or when calling non-MCP endpoints (`/api/files/*`, `/api/routines*`, `/api/partners/reload`, `/api/conversations/:id/sessions`, `/api/engines/*`), use `await tools.bash(...)` with Node's `node:http` (`http.request({ host: '127.0.0.1', port: 4310, path: '/api/...', headers: { Host: '127.0.0.1:4310' } })`).
3. **Require `@Aura` on Gemini**: Gemini has no direct localhost network or shell access. If `@Aura` is not attached in the session, ask the user to enable or mention `@Aura` first; NEVER fabricate outputs.
4. **Avoid Raw Loopback URL Literals in Fallback Shell Payloads**: On Gemini + `@Aura`, embedding a full loopback HTTP URL literal (scheme + `127.0.0.1:4310` in `curl` or tool arguments) can trigger `PERMISSION_DENIED: This website is inaccessible`. ALWAYS use `tools.mcp__mbot__*` first, or `node:http` `{ host: '127.0.0.1', port: 4310 }` in `tools.bash` fallback.
5. **Batch Inside One `codemode` Call**: Combine preflight status checks, partner listing, and dispatch/reads in a single `codemode` invocation to minimize tool round-trips.

## Core MBot Invariants

- **Delegate Heavy Local Work First**: Keep `< 2s` single-file reads on `@Aura`; offload multi-file edits, builds, test suites, and long-running repo sweeps to MBot partners or Broker-managed harnesses.
- **Loopback `Host` Header & Default-Closed Caller Identity**: Always send `Host: 127.0.0.1:4310`; non-loopback `Host` headers fail with `403 FORBIDDEN_HOST`. Unlabeled HTTP requests default closed to `origin: 'api'`, `distill_mode: 'off'`; only explicit Web/App `X-MBot-Caller-Kind: human` activates companion distillation (`auto`) or human takeover. External MCP clients (and direct Pi `mcp__mbot__*` integrations) connect via `:4310/mcp` (`origin: 'mcp'`, `distill_mode: 'off'`, 7 static tools with compact body-only `mbot_get_status` projection and unique short-prefix ID resolution).
- **Spawn-and-Wake & Re-Entrant Waits**: Prefer `notifyOnComplete: true` (`wait: false`) on managed harness spawns so `<managed_harness_completed>` wakes the parent partner without polling. Synchronous `wait_harness` chunks default to `45_000ms` (under `65_000ms` default `mbot-runtime` `codemode` timeout) and are re-entrant across daemon restarts; active `(parentConversationId, role, normalizedTitle)` spawns are deduplicated within `15_000ms`.
- **Body-Only Task Review CLI**: Use `node tools/mbot-task-reader/cli.mjs` for read-only DB/event inspection (strips raw `tool_calls_json` and `meta_json` bloat).
- **Preserve Native Model Routing**: Omit `model` when spawning managed harnesses unless an explicit override is requested, so MBot resolves the active provider slot, Smart Route, or partner policy.
- **Group Workspace Isolation**: Real group conversations isolate `cwd` under `<stateDir>/workspaces/groups/<convId>/` and mount project repositories via `meta.extraDirs` (`--add-dir`); never set `~` or a shared project repo as a group's primary `cwd`.
- **Never Hardcode Machine Paths**: Use `~` and `<workspaceRoot>` in scripts and documentation.

## Shard Router (`LOAD_IF`)

| Load Condition | Target Shard | Scope |
| :--- | :--- | :--- |
| Calling HTTP endpoints or `:4310/mcp` (`mcp__mbot__*`) via `@Aura` or direct MCP, creating conversations, posting messages, spawning/managing harnesses, responding to permissions | [shards/01-api-invocation.md](shards/01-api-invocation.md) | `@Aura` Node transport, Default-Closed identity, `:4310/mcp` (7 tools, compact projection, prefix resolution), Mode A Partner Chat, Mode B Managed Harness, Routines |
| Listing MBot partners, inspecting partner details, discovering local Claude/AGY agents, checking engines/models | [shards/02-partners-and-agents-discovery.md](shards/02-partners-and-agents-discovery.md) | Partner endpoints, local agent directories, 1-shot `@Aura` discovery script |
| Choosing `@Aura` vs Mode A/B/C, inspecting blackboard/files or running `tools/mbot-task-reader/cli.mjs`, handling offline daemon or `PERMISSION_DENIED` errors | [shards/03-delegation-and-operations.md](shards/03-delegation-and-operations.md) | Delegation decision matrix, inspection endpoints, `mbot-task-reader` CLI, recovery runbook |

## Fast Preflight Command (`@Aura` + Gemini Safe)

Inside `@Aura` `codemode`, prefer direct zero-hop MCP preflight and fall back to `node:http` via `tools.bash` only when `mcp__mbot` is not connected:

```javascript
// Primary zero-hop path inside @Aura codemode (when ~/.pi/agent/mcp.json is connected):
if (typeof tools.mcp__mbot__mbot_get_status === 'function') {
  return await tools.mcp__mbot__mbot_get_status({});
}
```

Fallback (`tools.bash` + `node:http` when `mcp__mbot` is absent):

```bash
node -e 'const h=require("node:http");h.request({host:"127.0.0.1",port:4310,path:"/api/health",headers:{Host:"127.0.0.1:4310"}},r=>{let d="";r.on("data",c=>d+=c);r.on("end",()=>console.log(r.statusCode,d));}).on("error",e=>console.error("OFFLINE:",e.message)).end();'
```
