# MBot i18n Glossary & Translation Rules

Canonical terminology reference for `zh-CN` (base locale) and `en-US` (target locale) across MBot Web UI, Daemon Server, and Desktop.

## General Rules

1. **Locale parity**: Every namespace JSON under `packages/web-ui/src/i18n/locales/zh-CN/` must have an exact key-for-key counterpart under `packages/web-ui/src/i18n/locales/en-US/`.
2. **Interpolation tokens**: Preserve all `{{varName}}` and `{{varName, format}}` placeholders verbatim in every locale. Never translate variable names inside `{{...}}`.
3. **Brand terms**: Canonical product and protocol names listed as *Keep verbatim* (including `MBot`, `Antigravity`, `Claude Code`, `Pro Trial`, `MCP`) must appear unchanged in `en-US` whenever present in `zh-CN`.
4. **Escape hatch**: Non-UI CJK literals (e.g., parser fixtures or intentional locale-detection patterns) inside locked `.ts`/`.tsx`/`.rs` files must carry an inline `// i18n-ignore` comment on the same line.
5. **Tooling**:
   - Audit parity and hardcoded CJK ratchet: `npm run audit:i18n` (or `node scripts/audit-i18n.mjs --strict`).
   - Extract keys from source: `npm run i18n:extract`.

## Canonical Term Matrix

| Term | Category | `zh-CN` | `en-US` | Rule |
| --- | --- | --- | --- | --- |
| `MBot` | Brand | `MBot` | `MBot` | Keep verbatim; never lowercase or translate. |
| `Antigravity` | Brand / Engine | `Antigravity` | `Antigravity` | Keep verbatim when referring to the engine/platform. |
| `AGY` | Engine Alias | `AGY` | `AGY` | Keep verbatim uppercase acronym. |
| `Claude Code` | Brand / Engine | `Claude Code` | `Claude Code` | Keep verbatim with title case and space. |
| `Ultra` | Quota Tier | `Ultra` | `Ultra` | Keep tier badge verbatim. |
| `Pro Trial` | Quota Tier | `Pro Trial` | `Pro Trial` | Keep verbatim; do not translate to Chinese or alter casing. |
| `Pro` | Quota Tier | `Pro` | `Pro` | Keep tier badge verbatim. |
| `Free` | Quota Tier | `Free` | `Free` | Keep tier badge verbatim. |
| `Harness` | Architecture | `执行引擎` / `Harness` | `Harness` | Use `执行引擎` in user-facing prose; `Harness` acceptable in diagnostics. |
| `Broker` | Architecture | `Broker` / `调度器` | `Broker` | Keep `Broker` in system diagnostics; `调度器` only with context. |
| `Daemon` | Architecture | `守护进程` / `Daemon` | `Daemon` | Use `守护进程` in general UI; `Daemon` in CLI/diagnostics labels. |
| `MCP` | Protocol | `MCP` | `MCP` | Keep verbatim uppercase acronym (Model Context Protocol). |
| `Skill` | Capability | `技能` / `Skill` | `Skill` | Use `技能` in prose and headings; `Skill` acceptable for file/ID tokens. |
| `Blackboard` | Collaboration | `黑板` | `Blackboard` | Use `黑板` in `zh-CN` UI and `Blackboard` in `en-US`. |
| `Smart Route` | Routing | `智能路由` | `Smart Route` | Use `智能路由` in `zh-CN`; `Smart Route` (or plural `Smart Routes`) in `en-US`. |
| `Worktree` | Git Isolation | `Worktree` / `工作树` | `Worktree` | Prefer `Worktree` in Git branch/isolation controls; `工作树` in explanatory hints. |
| `Epoch` | Runtime / Lease | `Epoch` / `代际` | `Epoch` | Prefer `Epoch` in lease/runtime metrics; avoid generic `时期`. |
| `Routine` | Automation | `定时任务` | `Routine` | Use `定时任务` (badge `定时`) in `zh-CN`; `Routine` in `en-US`. |
| `Partner` | Agent Identity | `伙伴` | `Partner` | Standardize on `伙伴` (avoid `搭档` or `代理` in new UI copy). |
| `Group` | Conversation | `群聊` | `Group` | Use `群聊` for multi-agent group conversations; `群组` when referring to group settings/scope. |
| `DM` | Conversation | `私聊` | `DM` | Use `私聊` in `zh-CN`; `DM` (or `Direct Message` in full descriptions) in `en-US`. |
| `Tauri` | Desktop Shell | `Tauri` | `Tauri` | Keep verbatim proper noun. |
| `/btw` | Slash Command | `/btw` | `/btw` | Keep slash command literal verbatim; translate only its description. |
| `Compact` | Action | `压缩整理` / `压缩` | `Compact` | Use `压缩整理` for blackboard/context compaction actions. |
| `Steer` | Queue Delivery | `插队引导` | `Steer` | Distinguish mid-turn steering (`插队引导`) from queued delivery. |
| `Queue` | Queue Delivery | `排队` / `队列` | `Queue` | Use `排队` for delivery mode verb and `队列` for queue list noun. |
| `Permission Modes` | Security / Policy | `权限模式` | `Permission Modes` | Use `权限模式` in `zh-CN` and `Permission Modes` in `en-US`. |

## Review Checklist for Translators

- Check `scripts/i18n-ratchet.json` for `lockedPaths` and `brandTerms` enforced in CI.
- Keep `en-US` UI labels concise (sentence case for descriptions, title case for navigation/section headers).
- Never introduce machine-specific absolute home paths into docs, locale JSON, or ignore comments.
