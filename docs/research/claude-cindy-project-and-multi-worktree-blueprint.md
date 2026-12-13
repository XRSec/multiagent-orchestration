---
doc_id: CLAUDE-CINDY-PROJECT-MULTI-WORKTREE-BLUEPRINT
status: CURRENT
version: 1.0.0
last_verified: 2026-12-13
language: en-US
---

# First-Class Projects & Multi-Worktree Lifecycle: Claude Desktop (`v18.19841.1`) + Cindy Comparative Blueprint

Synthesizes REA's reverse-engineering audit of Claude Desktop `ion-dist.asar` (`Local Environment` / `Space` / `folderWorktrees`) with Cindy's production specifications (`project-settings.md`, `worktrees.md`, `session-explicit-project-ownership.md`, `worktree-new-task-checkout.md`, `task-archive-worktree-changes.md`, `worktree-recycle-boundaries.md`, and `worktreePaths.ts`).

---

## 1. Cross-Product Architecture Matrix (Claude Desktop vs. Cindy vs. MBot)

| Dimension | Claude Desktop (`v18.19841.1` `ion-dist`) | Cindy (`maker-shared` + `host` + `desktop`) | MBot Full Target (`T149`–`T153`) |
| :--- | :--- | :--- | :--- |
| **Project Entity & Identity** | `LocalEnvironment` (`name`, `target`, `worktree.preference`) + `Space` (`icon`, `color`, `instructions`, `folders`) | Unified Project Profile: `name`, 4-in-1 `icon` (Lucide+12 tag colors / Emoji / `×31` NFKC monogram / media image + 24h auto-discovered repo icon), up to 10 shared `directories` | `workspace_projects` SQLite registry + 4-in-1 `ProjectAvatar` + local repo icon auto-discovery (`mbot-media://`) + dynamic turn-start inheritance of `extraDirs` & post-cache-boundary `instructions` |
| **Creation Flow** | `Select folder` + `takenNames` dedup + worktree toggle | 2-segment `本地文件夹` \| `仓库导入`; pasting Git URL into Name auto-switches to clone; auto-allocates `<creationRoot>/<name>` (`-2`, `-3`) or binds existing folder | Dual-source `ProjectEditorDialog` + one-time 3-benefit intro card when `projects.length === 0` (`featureIntro.project.seen`) |
| **1 Project -> N Worktrees** | `originCwd` + `harnessCwd` + `worktreePath` + `folderWorktrees` (`Bb(e)` active filter) folded under single project | Pure separator-preserving `worktreePaths.ts` folding (`.cindy-worktrees`, `.xdt-worktrees`, `.worktrees`, `.claude/worktrees`) + explicit `session.projectDir` ownership | `worktree-path-folding.ts` + explicit `conv.meta.projectDir` ownership + Sidebar collapsible `main` + `N` branch sub-trees with dirty indicator & per-tree `+` new chat |
| **New-Session Branch \| Worktree Capsule** | Per-environment worktree preference | `Branch \| Worktree` capsule beside project picker: source branch switch, `Run in isolated copy (worktree)` toggle, `Enter existing worktree` list, first-send provisioning lock, `.worktreeinclude` untracked copy | `HeroBranchWorktreeCapsule` next to `ProjectAvatar` picker in `NewCollaborationHome` + first-send worktree provisioning + `.worktreeinclude` copy & `.worktree-keep` protection |
| **Delete & Archive Safety** | Pre-delete scan (`losesWork`, `stopsCommands`, `attachedRoutineCount`, `earlierConversationCount`, `alsoDelete` worktrees) | Primary folder never deleted; session archive runs `removal-preview` (`clean`/`dirty`/`git-operation`), snapshots dirty changes, removes worktree dir while **keeping Git branch**, and offers 1-click **Restore worktree** on reopen | `ProjectDeleteDialog` impact precheck + conversation archive worktree snapshot/cleanup + `MissingWorktreeRestoreBanner` 1-click branch recreation |