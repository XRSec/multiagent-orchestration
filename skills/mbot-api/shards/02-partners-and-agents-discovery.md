---
doc_id: SKILL-MBOT-PARTNERS-AGENTS-DISCOVERY
status: CURRENT
version: 1.2.0
last_verified: 2026-12-13
language: en-US
---

# Shard 02: Listing Available Partners, Agents, Harnesses & Models

Parent router: [../SKILL.md](../SKILL.md). Defines exact discovery endpoints and filesystem paths for MBot Partners and local Claude/AGY Agents. All executable probes use `node:http` so they work identically on Gemini + `@Aura` and local shells.

## 1. Partners vs. Agents Taxonomy

- **MBot Partner (`partnerId`)**: Persistent persona bundle (`manifest.json`, `SOUL.md`, `mcp.json`) registered in MBot (`partners/` or `.mbot/partners/`). Invoked through Mode A conversations (`/api/conversations`).
- **Local Agent (`agentName`)**: Markdown agent profile with YAML frontmatter (`name`, `description`, `tools`, `model`) resolved by `readAgentDefinition` in `packages/daemon-server/src/orchestrator/managed-harness-helpers.ts`. Invoked through Mode B (`POST /api/managed-harnesses` with `agentName`).

## 2. How to List & Inspect MBot Partners

| Method & Route | Purpose | Returned Fields |
| :--- | :--- | :--- |
| `GET /api/partners` | List all registered MBot partners | Array of `{ partnerId, name, description, defaultHarness, modelTier, defaultModel, defaultEffort, allowedTools, skills, mcpServers, delegatesTo, runtimeEpochSha256 }` |
| `GET /api/partners/:id/detail` | Fetch full partner manifest, `soulMarkdown`, `mcpConfig`, `sourceOrigin`, `sourceDir`, `readOnly` | Single `PartnerDetailRecord` |
| `POST /api/partners/reload` | Hot-reload partner directories from disk without restarting daemon | Updated partner array |
| `GET /api/partners/bundled` | List all bundled built-in partners and installation status | Bundled partner descriptors |
| `POST /api/partners/restore-bundled` | Restore deleted built-in partners or reset a built-in partner to defaults | `{ partnerIds?: string[], overwrite?: boolean }` |
| `POST /api/partners` | Create a new workspace partner | Created `PartnerDetailRecord` |
| `PUT /api/partners/:id` | Update partner manifest, `soulMarkdown`, or capabilities | Updated `PartnerDetailRecord` |
| `DELETE /api/partners/:id` | Delete a custom partner (built-in partners are protected) | Deletion status |

## 3. How to List Available Local Agents (`agentName`)

`ManagedHarnessManager` resolves `agentName` in strict precedence order (`readAgentDefinition` in `packages/daemon-server/src/orchestrator/managed-harness-helpers.ts`):

1. `<cwd>/.claude/agents/<agentName>.md` (project-local Claude Code agents)
2. `<workspaceRoot>/.claude/agents/<agentName>.md` (MBot workspace Claude Code agents)
3. `~/.claude/agents/<agentName>.md` (global user Claude Code agents, typically `lead-orchestrator`, `lo-scout`, `lo-worker`, `lo-gate`)

Additional agent & partner definition directories on disk:

- `<workspaceRoot>/.agents/agents/*.md` and `~/.agents/agents/*.md` (Antigravity custom agent profiles)
- `<workspaceRoot>/partners/<id>/manifest.json` (workspace MBot partners)
- `<workspaceRoot>/.mbot/partners/<id>/manifest.json` (imported/state MBot partners)

## 4. How to List Harnesses, Models, Smart Routes & Capabilities

| Method & Route | Purpose |
| :--- | :--- |
| `GET /api/engines/status` | Check installed CLI paths, login/auth state, and quota status for `agy` and `claude-code` |
| `GET /api/models/catalog` | List enabled models across `agy` and `claude-code` (`?refresh=1` to force refresh) |
| `GET /api/models/routes` | List user-configured Smart Routes (`route:<id>`) |
| `GET /api/capabilities` | List self-managed `.mbot/skills/` and `.mbot/mcp.json` servers |
| `GET /api/settings` | Read workbench defaults (`defaultCwd`, `defaultHarness`, `defaultStartupModel`, `defaultAuxModel`, `defaultPassiveModels`) |

## 5. One-Shot `@Aura` Discovery Command (Partners + Local Agents + Engines)

Run once inside `@Aura` `codemode` (`tools.bash`) to inspect all available partners, local agents, and engine readiness in a single call:

```bash
node - <<'EOF'
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), http = require("node:http");
const get = (p) => new Promise((res) => {
  const req = http.request({ host: "127.0.0.1", port: 4310, path: p, headers: { Host: "127.0.0.1:4310" } }, (r) => {
    let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => { try { res(JSON.parse(d)); } catch { res({ raw: d }); } });
  });
  req.on("error", (e) => res({ error: e.message }));
  req.end();
});
(async () => {
  const [health, partners, engines, routes] = await Promise.all([
    get("/api/health"), get("/api/partners"), get("/api/engines/status"), get("/api/models/routes"),
  ]);
  console.log("HEALTH:", JSON.stringify(health.data || health));
  console.log("PARTNERS:");
  for (const p of partners.data || []) {
    console.log(`  - ${p.partnerId} (${p.name}) | harness=${p.defaultHarness} | model=${p.defaultModel || p.modelTier}`);
  }
  console.log("LOCAL_AGENTS:");
  for (const [scope, dir] of [["global-claude", path.join(os.homedir(), ".claude", "agents")], ["cwd-claude", path.resolve(".claude", "agents")], ["cwd-agy", path.resolve(".agents", "agents")]]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort()) {
      const raw = fs.readFileSync(path.join(dir, f), "utf8");
      const desc = (/^description:\s*(.+)$/m.exec(raw) || [])[1] || "";
      console.log(`  - [${scope}] ${f.replace(/\.md$/, "")} | ${desc.slice(0, 90)}`);
    }
  }
  console.log("ROUTES:", (routes.data || []).map((r) => `${r.id}:${r.name}`).join(", ") || "none");
  console.log("ENGINES:", JSON.stringify(engines.data?.engines ? Object.keys(engines.data.engines) : engines));
})();
EOF
```
