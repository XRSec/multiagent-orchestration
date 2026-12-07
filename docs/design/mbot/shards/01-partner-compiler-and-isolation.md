---
doc_id: MBOT-DESIGN-COMPILER
status: CURRENT
version: 1.0.0
last_verified: 2026-12-03
language: en-US
---

# Shard 01: Folder-per-Partner Compiler & Least-Privilege Isolation

Parent router: [../INDEX.md](../INDEX.md). Governs engine-agnostic partner source bundles under [../../../../partners/](../../../../partners/) and harness compilation in [../../../../packages/agent-bridge/src/compiler/](../../../../packages/agent-bridge/src/compiler/).

## 1. Folder-per-Partner Source Bundle Contract

Store every partner in `partners/<partner-id>/` where directory basename matches `manifest.id` (`loadPartnerSourceBundle` in `compiler/loader.ts`):
- `manifest.json` (`PartnerManifestSchema`): Declares `id`, `name`, `description`, `modelTier` (`flash | pro | flash_lite | inherit`), optional `harnessModels`, runtime defaults (`defaultHarness`, `defaultModel`, `defaultEffort`, `ultracode`, `fallbackModels`, `defaultPermissionMode`), boolean `mainAgent` / `subagent` role flags, `inheritCustomizations: false`, `nativeTools`, `skills` (`skillMode: "allowlist"`), and `mcpServers` (`mcpMode: "allowlist"`).
- `SOUL.md`: Pure Markdown persona body (`extractCleanSoulBody` strips UTF-8 BOM and accidental frontmatter fences). Compiled verbatim as the full System Prompt; `systemPrompt.append` is forbidden.
- `mcp.json` (`PartnerMcpConfigSchema`): Partner-private HTTP or Stdio MCP specs resolved alongside optional `sharedMcpPool`.
- `skills/<skill-name>/SKILL.md`: Partner-private skills resolved alongside `shared:<skill-name>` grants from `sharedSkillsRootDir`.

## 2. Deterministic Capability Snapshot, Tool Mapping & Drift Detection

- **Capability Snapshot (`resolvePartnerRuntimeSnapshot`)**: Computes a canonical SHA-256 `runtimeEpochSha256` across `manifest`, target `harness`, `soulSha256`, mapped `allowedNativeTools`, recursive skill directory hashes (`contentSha256`), and canonicalized MCP specs (`configSha256`). `hasRuntimeEpochDrifted` compares snapshots so `DaemonSessionSupervisor` flags live sessions requiring reload after disk edits.
- **Cross-Harness Native Tool Mapping (`compiler/tool-name-mapper.ts`)**: `mapNativeToolName` and `mapNativeToolsForHarness` deterministically translate native tool names between `agy` (`read_file`, `grep_search`, `find_by_name`, `edit_file`, `write_file`, `run_command`, `search_web`, `read_url_content`) and `claude-code` (`Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash`, `WebSearch`, `WebFetch`), deduplicating results. When `harness === 'claude-code'` and `MapNativeToolsOptions.hasGrantedSkills === true` (`resolvedSkills.length > 0`), `mapNativeToolsForHarness` automatically appends `Skill`.

## 3. AGY & Claude Code Target Compilation

1. **`AgyPartnerCompiler` (`compiler/agy-compiler.ts`)**:
   - Stages allowlisted skills into `.bridge/compiled-partners/skills/<partner-id>/<skill-name>/` and emits `.bridge/compiled-partners/<partner-id>.md`.
   - Enforces `agy 1.5.22` frontmatter constraints: `inheritCustomizations: false` (never `inheritScopes`), `model` bound strictly to `manifest.modelTier`, `mcpServers` serialized as `[{ name }]` objects without disk secrets, and concrete `manifest.harnessModels?.agy` carried out-of-band on `CompiledPartnerArtifact.harnessModel`.
   - Registers `.bridge/compiled-partners` into `<workspaceRoot>/.agents/agents.json` (default `registerAgentsJson: 'workspace'`) or `customAgentsJsonPath` (`registerAgentsJson: 'custom'`) while preserving existing `entries` and `inherits`, or skips registration when `registerAgentsJson: 'none'`.
2. **`ClaudeCodePartnerCompiler` (`compiler/claude-code-compiler.ts`)**:
   - Compiles the identical `PartnerSourceBundle` into `.bridge/compiled-partners/claude-agents/<partner-id>.md` without mutating partner source files.
   - When `resolvedSkills.length > 0`, stages private and shared allowlisted skills into `.bridge/compiled-partners/claude-plugins/<partner-id>/skills/<skill-name>/` alongside `.claude-plugin/plugin.json` (`name: "mbot-partner-<partner-id>"`), returning `CompiledPartnerArtifact.compiledPluginDir` for isolated `--plugin-dir` mounting.
