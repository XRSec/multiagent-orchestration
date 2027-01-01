---
doc_id: MBOT-DESIGN-13
status: CURRENT
version: 1.0.0
last_verified: 2026-12-20
language: en-US
---

# Shard 13: Federation Mesh, Projects, Git Worktrees & Tauri 2 Desktop

Parent router: [../INDEX.md](../INDEX.md). Authoritative architecture specification for **Ed25519 Federation Mesh**, **Workspace Projects & Git Worktrees**, **Loopback File Open-With**, **Tauri 2 Native Desktop (`MBot.app`)**, **Mobile Web UX**, and **One-Way Feishu Webhooks**.

---

## 1. Ed25519 Federation Mesh (`federation/v1`)

`packages/daemon-server/src/federation/` enables multiple MBot Daemons to collaborate in a shared group chat while keeping agent compute strictly local to each owner's machine.

### 1.1 Identity, Outbound Tunnel & Wire Protocol
- **Ed25519 Node Identity (`node-identity.ts`)**: Generates a persistent Ed25519 keypair under `<stateDir>/node-identity.json` (`nodeId = 'node_' + sha256(publicKeyPem).slice(0, 12)`). `EnvelopeVerifier` enforces `DEFAULT_MAX_SKEW_MS = 5 * 60_000` (5 min) and an LRU nonce table (`DEFAULT_MAX_NONCE_ENTRIES = 10_000`) against replay.
- **Reverse-Outbound Tunnel (`federation-ws-gateway.ts`, `federation-peer-client.ts`)**: The inviting Host exposes `/api/federation/ws` (`FEDERATION_WS_PATH`) as the authoritative room `stream_seq` ledger. Joining Peers open an outbound auto-reconnecting WebSocket (`1s..30s` backoff) with **zero inbound ports** or public IP required, syncing via `room_snapshot` and incremental `sync_delta` (`afterSeq`).
- **Mention Disambiguation & Anti-Loop (`federated-routing.ts`, `federation-service.ts`)**: `resolveFederatedMentionTargets` resolves unique bare `@partnerId` mentions or disambiguates collisions via `@partner@nodeAlias` / `@partner@nodeId`, enforcing `FEDERATION_DEFAULT_MAX_HOPS = 2`. `sanitizeFederationProcessSummary` strips home paths and limits summaries (`MAX_SUMMARY_ITEMS = 8`, `MAX_SUMMARY_CHARS = 80`) so raw trajectories never cross the wire.

### 1.2 Cross-Node Permission Guard, Memory Split & Guest Invites
- **Symmetric Physical-Host Guard (`cross-node-permission-guard.ts`)**: `resolveEffectiveCrossNodePermissionPolicy` evaluates permissions on the Daemon physically hosting the invoked partner. When `callerNodeId !== localNodeId`, `CrossNodePolicy` (`'downgrade_to_ask' | 'read_only_only' | 'trust_peer'`) governs tools: read-only tools may run, while mutating/shell tools downgrade to interactive `ask` (`downgrade_to_ask`, default) or fail closed (`read_only_only`), ignoring remote `bypass` claims.
- **Shared vs. Local-Only Memory**: Shared group context (`S-*`, `W-*`, `A-*`) syncs with explicit node/actor attribution, whereas personal memories and `U-*` / `G-*` behavior priors remain strictly local (`isLocalHost === true` in `federated-daemon-to-daemon-group-mesh-blueprint.md` & `actor-isolation-guard.ts`).
- **Scoped Guest Invites (`packages/daemon-server/src/http/group-invite-store.ts`, `contracts-remote-access.ts`)**: `GroupInviteStore` issues SHA-256 hashed, timing-safe single-conversation guest tokens (`group-invites.json`) scoped to `GROUP_INVITE_ROLES` (`'read_only' | 'collaborator'`).

---

## 2. Workspace Projects, Git Worktrees, Checkpoints & Open-With

### 2.1 First-Class Projects (`workspace_projects`)
- **Project Registry (`packages/daemon-server/src/projects/project-store.ts`, `project-service.ts`)**: Persists `workspace_projects` in SQLite WAL with unique `rootPath`, `extraDirs` (`MAX_PROJECT_EXTRA_DIRS = 10`, validated non-overlapping and excluding home/managed group directories), project `instructions` injected post-`PROMPT_CACHE_BOUNDARY` (`project-runtime-context.ts`), `worktreeEnabled`, `defaultBaseBranch`, and 4-stage SSRF-safe auto-icon discovery (`project-auto-icon.ts`).
- **Multi-Root File Search & Diff Review (`workspace-files-roots.ts`, `workspace-diff-routes.ts`, `RightSidebarDiffTab.tsx`)**: `resolveWorkspaceRoots` combines `baseCwd`, conversation `cwd`, and `meta.extraDirs` for `/api/files/{read,raw,search}` and `/api/files/diff` (`uncommitted | branch | turn` scopes, `MAX_DIFF_FILE_BYTES = 512 KiB`, `MAX_DIFF_TOTAL_LINES = 8000`) with split/unified views and inline review comments.
- **Loopback-Guarded Open-With (`workspace-files-open-routes.ts`, `workspace-files-open-apps.ts`)**: `GET /api/files/open-apps` and `POST /api/files/open` enforce `isDirectLoopbackRequest` (returning `403 LOCAL_ONLY` to remote origins) and launch only static-allowlist desktop apps (`APP_CATALOG`, shell-free `execFile`/`spawn`).

### 2.2 Git Worktrees & Hidden Ref Checkpoints
- **Crash-Safe Git Worktree Lifecycle (`git-worktree-manager.ts`, `worktree-include-and-restore.ts`)**:
  - `createIsolatedWorktree` stages `.mbot-preparing` PID markers (allowing `reclaimOrphanPreparingWorktrees` to clean crashed leftovers), branches under `<parent>/.mbot-worktrees/<repo>`, and copies matching untracked files declared in `.worktreeinclude` (`MAX_WORKTREE_INCLUDE_FILE_BYTES = 5 MiB`).
  - `removeManagedWorktree` refuses to remove the main worktree, dirty worktrees (without `force`), or directories containing a `.worktree-keep` sentinel (`hasWorktreeKeepMarker`). `getConversationWorktreeStatus` and `restoreConversationWorktree` recreate deleted worktree directories from surviving branches.
- **Non-Intrusive Hidden Git Checkpoints (`git-ref-checkpoint.ts`, `git-checkpoint-rollback-guard.ts`)**:
  - `captureHiddenGitCheckpoint` snapshots working trees into `refs/mbot/checkpoints/<conv>/<msgId>-<pre|post>` (`MAX_CHECKPOINT_REFS_PER_CONV = 40`) using a temporary `GIT_INDEX_FILE` in `os.tmpdir()`, leaving `.git/index` and `HEAD` untouched.
  - `previewRestoreFromHiddenGitCheckpoint` and `executeGuardedCheckpointRestore` perform a conflict dry-run (`untracked_collision`, `directory_collision`, `invalid_path`) and capture a `preRestore` safety ref before restoring files.

---

## 3. Tauri 2 Native Desktop, Mobile Web & Feishu Webhooks

### 3.1 Tauri 2 macOS Shell (`packages/desktop/`)
- **Supervision & 2-Switch Quit Policy (`lib.rs`, `daemon_supervisor.rs`, `quit_policy.rs`)**: `MBot.app` (`com.xrsec.mbot`) probes `:4310/api/health` (`1200ms` timeout) to attach or spawn detached `SessionRunnerBroker` and `daemon-server` processes. Window close hides to the system tray/Dock (`tray.rs`, `macos_dock.rs`). On app exit, `execute_quit_policy` reads `keep_daemon_alive` and `keep_broker_alive` (both default `true` in `desktop-config.json`), preserving enabled services and gracefully terminating disabled ones.
- **Apple-Native Rendering Acceleration (`macos_accel.rs`, `Info.plist`)**: Enables Core Animation/Metal layer backing (`NSView::setWantsLayer(true)`), opaque `#FAF9F6` / `#18181B` `NSWindow` theme syncing (`set_window_theme_surface`), swipe-navigation gesture suppression on `WKWebView`, `AppNapGuard` (`NSActivityUserInitiatedAllowingIdleSystemSleep`), and `WebContent` crash reload recovery.
- **macOS Physical Notch Dynamic Island (`macos_notch.rs`)**: Native AppKit `NSPanel` controller on macOS screens with physical notches (Idle, Alert, and Recent-Conversations panels, multi-display hot-plug sync, and outside-click collapse). Strictly native desktop only—there is **no Web notch**.
- **Notifications & Differentiated Event Tones (`macos_notif.rs`, `macos_sound.rs`)**: Delivers bundled macOS `UNUserNotificationCenter` alerts with click-to-focus activation; when OS notifications are unavailable or muted, `macos_sound.rs` synthesizes and plays differentiated in-memory PCM WAV chimes (`Done`, `Confirm`, `Error`) via `NSSound` (non-Web desktop).
- **Sanitized `mbot://` Deep Links & Scoped Chat Lookup (`deep_link.rs`, `DesktopDeepLinkHost.tsx`, `scoped-message-search.ts`)**: `sanitize_mbot_deep_link` enforces `MAX_DEEP_LINK_LEN = 2048` and blocks `mbot://avatar/...` sentinels while routing `mbot://open`, `mbot://settings/<tab>`, `mbot://invite/<token>`, and `mbot://chat/<convId>?msg=...&thread=...`. Scoped in-chat search (`GET /api/conversations/:id/messages?q=...`, `handleScopedMessagesSearch`) enforces conversation/topic isolation and guest invite scope checks.
- **Rust Desktop i18n (`packages/desktop/src-tauri/src/i18n.rs`)**: Embeds `zh-CN/desktop.json` and `en-US/desktop.json` via `OnceLock` (`resolve_desktop_locale`) across menus, tray, and notch UI.

### 3.2 Responsive Mobile Web & One-Way Feishu Webhook
- **Mobile Web UX (Android APK Discontinued)**: Mobile access uses `@multiagent/web-ui`'s responsive `<= 640px` Mobile Web layout (bottom sheets, `HapticLongPress`, mobile reading mode, swipe-back/composer guards); standalone Android APK builds are discontinued.
- **One-Way Feishu Custom Webhook (`packages/daemon-server/src/callbacks/feishu-webhook.ts`)**: Signs interactive Feishu cards via v2 HMAC-SHA256 (`computeFeishuWebhookSign`) with color-coded headers (`green` completed, `orange` permission, `red` error) and `?conv=` deep-link buttons; strictly one-way outbound notification delivery (no bidirectional IM bridge).

---

## 4. REST, WebSocket & Desktop IPC Surface

| Surface | Endpoint / IPC Command | Implementation & Guard |
| :--- | :--- | :--- |
| **Federation Identity, Rooms & WS** | `GET/PUT /api/federation/identity`, `POST/GET/DELETE /api/federation/invites*`, `POST /api/federation/join`, `GET /api/federation/rooms/:convId`, `PUT .../trust-policy`, `WS /api/federation/ws` | `federation-routes.ts`, `FederationWsGateway`, `FederationPeerManager`, `CrossNodeTurnContextRegistry` |
| **Guest Invites** | `GroupInviteStore` (`packages/daemon-server/src/http/group-invite-store.ts`) | Timing-safe SHA-256 token redemption scoped to `conversationId` and `read_only \| collaborator` role |
| **Projects & Git Worktrees** | `GET/POST /api/projects`, `GET /api/projects/git-status`, `GET /api/projects/auto-icon`, `PATCH/DELETE /api/projects/:id`, `POST /api/projects/:id/worktrees`, `GET/POST /api/conversations/:id/worktree-{status,restore}`, `/api/workspaces/worktrees*` | `buildProjectRoutes` (`project-routes.ts`), `buildWorktreeRoutes` (`worktree-routes.ts`), `git-worktree-manager.ts`, `worktree-include-and-restore.ts` |
| **Workspace Files, Diff & Open-With** | `GET /api/files/{read,raw,search,diff}`, `GET /api/files/open-apps`, `POST /api/files/open` | `workspace-files-roots.ts`, `workspace-diff-routes.ts`, `buildWorkspaceOpenWithRoutes` (`isDirectLoopbackRequest`) |
| **Tauri 2 Desktop IPC (`commands.rs`)** | `get_desktop_status`, `set_keep_daemon_alive`, `set_keep_broker_alive`, `set_notch_island_enabled`, `show_notch_notification`, `sync_notch_recent_conversations`, `play_notification_sound`, `set_window_theme_surface`, `consume_pending_deep_link`, `set_desktop_locale` | `packages/desktop/src-tauri/src/{lib,commands,quit_policy,macos_notch,macos_sound,macos_accel,deep_link,i18n}.rs` |

---

## 5. Verification

Run targeted verification:

```bash
npm --prefix packages/daemon-server run typecheck && node --test --test-timeout=60000 packages/daemon-server/tests/federation*.test.ts packages/daemon-server/tests/t151-*.test.ts && cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml
```
