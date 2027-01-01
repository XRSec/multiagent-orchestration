---
doc_id: DOCS-DESIGN-MBOT-SHARD-10
status: CURRENT
version: 2.0.0
last_verified: 2026-12-20
language: en-US
---

# Shard 10: Four-Layer Group Blackboard, `affairs` Bus, Topic Isolation & Workflow Closed Loop

Parent router: [../INDEX.md](../INDEX.md). Extends [Shard 08](08-compute-lease-blackboard-and-codemode-mcp.md) and [Shard 09](09-companion-distiller-rolling-epochs-and-peer-awareness.md) with the Track T34/T35/T177 four-layer Group Blackboard, multi-intent splitting, OCC + affair hygiene guards, topic isolation, source-session sync, and Lead-activated workflow closed loops.

> **Design Laws**:
> 1. **Single Authoritative Store + Bounded JSON Projection**: SQLite WAL (`group_blackboard_entries`, `group_blackboard_affairs`, `group_workflows`, `group_workflow_runs`, `group_blackboard_digests`) is the sole write authority; `.mbot/groups/<convId>/blackboard.json` is an atomic derived projection (`trimDiskBlackboardAffairs` caps `done` at `MAX_DISK_DONE_AFFAIRS = 20` newest records).
> 2. **Zero Visual Workflow Editor**: Workflows are authored programmatically (`mbot_upsert_workflow`); Web UI (`GroupBlackboardDrawer`, `WorkflowProgressStrip`, `GroupAffairsSection`) renders read-only progress and lightweight controls.
> 3. **Byte-0 Prefix Cache Preservation**: All blackboard/affairs/workflow/control tools stay inside the static `mbot-runtime` `mbot_codemode` tool (`top-level tool schema count = 1`); per-turn state updates append strictly at the user message tail (`mode="delta"`).

---

## 1. Four-Layer Data Model & Multi-Intent Splitting

| Layer | SQLite Carrier | Semantic Role | Lifecycle & Retention |
| :--- | :--- | :--- | :--- |
| **L0 — Immutable Raw Truth** | `messages` | Verbatim user and partner text; never mutated | Permanent; referenced via `rawMessageId` for lossless `board_raw` / Verifier audit |
| **L1 — Atomic Split Entries** | `group_blackboard_entries` (`E-<seq>.<sub>`) | Multi-intent user turns split into `<= MAX_SPLIT_ITEMS = 5` atomic `{}` records (`topic`, `userRequest`, `companionUnderstanding`, `botReply`, `touchedFiles`, `affairId`) | Hot unarchived window; **exempt from compaction while referenced by any active affair** |
| **L2 — Live Coordination State** | `group_blackboard_affairs` (`A-<n>`) + `group_workflow_runs` | Authoritative ledger (`todo`, `in_progress`, `awaiting_verify`, `done`, `dropped`) linked to workflow stage, owner, assignee, `deliverables`, `evidence`, and orthogonal `verdict` | Mutated via CAS optimistic concurrency (`revision`), 3-way merge, and affair hygiene guards |
| **L3 — Semantic Digests** | `group_blackboard_digests` (`G-*`, `W-*`, `S-*`, `U-*`) | Durable rules: global (`G`), `cwd`-scoped workspace (`W`), group state (`S`), user constraints (`U`) | Updated via `ADD` / `SUPERSEDE` / `REVOKE`; folded from archived entries and completed affairs |

---

## 2. Write Ownership, OCC & Affair Hygiene Guards

### 2.1 Role Read/Write Matrix

| Role | Default Read Projection | Permitted Writes | Hard Forbidden Writes |
| :--- | :--- | :--- | :--- |
| **Companion Distiller** (`companion_distiller`) | `preset: "distiller"` (omits verbose `botReply`) | L1 atomic `entries`, `companionUnderstanding`, L3 `digests`, `ADD` new `affairs.todo` | **MUST NOT** overwrite `status`/`stage`/`assignee`/`workflowRunId`/`verdict` of active Lead-owned affairs |
| **Group Lead** (`role: "lead"`) | `affairs` + `workflow.activeRun` + delta `entries` | `workflow_activate`, `workflow_advance`, `workflow_control`, claim/assign `affairs`, finalize `done` | Cannot mutate verbatim `messages` or self-approve permissions |
| **Worker / Managed Subagent** | `preset: "worker_brief"` (target `affair` + `digests.workspace`) | Append `DeliverableReceipt` to `affair.deliverables`, transition `in_progress -> awaiting_verify` | **MUST NOT** set `verdict: "passed"` or `status: "done"`; blocked from `workflow_activate` / `mbot-control` |
| **Independent Verifier** (`lo-verifier` / auditor) | `preset: "verifier_audit"` (verbatim `userRequest.raw` + `deliverables`) | Set orthogonal `verdict` (`passed` / `failed`) and append `evidence` | Zero code edits; cannot alter `userRequest` |
| **MBot Admin** (`@default` / `mbot-control`) | Cross-conversation `board_read` (`preset: "affairs_only"`) | Author declarative `group_workflows` (`mbot_upsert_workflow`), manage partners & non-secret settings | Never exposes plaintext secrets or `respond_permission` |

### 2.2 CAS Revision, 3-Way Merge & Hygiene Guards (`affair-occ-merge.ts`, `affair-hygiene-guard.ts`)
- **Optimistic Concurrency**: Every row in `group_blackboard_affairs` carries `revision`. Orthogonal concurrent patches merge deterministically; same-field collisions fail closed with `REVISION_CONFLICT` (`409`).
- **Affair Hygiene Guards (`packages/daemon-server/src/blackboard/affair-hygiene-guard.ts`)**:
  - `findDuplicateOpenAffair` normalizes titles (`normalizeAffairTitle`) to prevent duplicate open `todo`/`in_progress`/`awaiting_verify` rows.
  - `isUnrelatedDoneTitleOverwrite` blocks unrelated title rewrites on already-`done` affairs using token Jaccard (`< 0.25`), overlap (`< 0.5`), and bigram Dice (`< 0.35`) guards.
  - `findMatchingParentOpenAffair` links child track/affair tokens (`T\d+`, `A-\d+`) back to open parent affairs without duplication.

---

## 3. Orthogonal Quality Verdict, Five-Stage Loop & Source-Session Sync

- **Direct Worker Receipts (`worker-receipt-bridge.ts`)**: When a Broker-managed child harness bound to `affairKey` settles, `ManagedHarnessManager` deterministically attaches a `DeliverableReceipt` (`summary`, `files`, `checks`, `unresolvedRisks`) to `affair.deliverables` and advances `in_progress -> awaiting_verify`.
- **Five-Stage Closed Loop**:
  1. **Beat 1 (`<= 2800ms` fail-open)** appends optional `<companion_brief>` at user turn tail.
  2. **Lead Triage**: Direct Q&A stays clean (`workflow = null`); multi-stage tasks activate `group_workflows` (`WorkflowProgressStrip`).
  3. **Scoped Worker Execution**: Workers read `worker_brief` and emit structured `deliverables`.
  4. **Independent Verification**: Verifier checks `verifier_audit` (`userRequest.raw` vs. `deliverables`) and records orthogonal `verdict` (`passed` / `failed`) + `evidence`.
  5. **Beat 2 & Compaction**: Splits turns (`<= 5`), adds untracked `todo` items, and folds archived entries.
- **Source-Session Sync Isolation (`packages/daemon-server/src/orchestrator/source-session-opener.ts`)**: Opening a live/historical CLI `externalSessionId` creates a hidden 1:1 DM (`hiddenInSidebar: true`, `sourceGroupId`) whose mirrored turns carry `meta.sourceSynced = true` and strip injected blackboard tags (`stripInjectedPromptBlocks`). Both `scripts/memory-curation-check.mjs` and `memory-curation-tools.ts` exclude `sourceSynced` mirrors from duplicate message counting and memory curation.

---

## 4. Topic Isolation, Compaction, Delta Push & Epoch Handoff (`L1.5`)

1. **Topic Scope & Visibility Rules (`thread-scope-helpers.ts`, `epoch-store.ts`)**:
   - `EpochStore` isolates active epochs, tokens, external session IDs, and handoff claims by `(conversationId, threadId, partnerId)`; `ScopedCursorStore` qualifies topic cursors and group lease sentinels by `threadId`.
   - `addEntryScope` / `VISIBLE_ENTRIES` enforces strict visibility: the main timeline reads `thread_id IS NULL` only, while topics inherit main entries plus their own (`thread_id IS NULL OR thread_id = ?`).
   - `compactAndLearn` archives only the active writing layer; automatic topic summaries stay out of shared group digests, while `affairs` and `workflow` state remain group-shared.
2. **Active-Affair Compaction & `blackboard.json` Projection (`compact-learn.ts`, `blackboard-projection.ts`)**:
   - At `BLACKBOARD_HIGH_WATERMARK = 36`, `compactAndLearn` exempts any `E-<seq>` referenced by `fromEntries` of an active affair (`todo`, `in_progress`, `awaiting_verify`).
   - `GroupBlackboardStore.projectBlackboardJson` writes `.mbot/groups/<convId>/blackboard.json` atomically, capping projected `done` affairs at the `MAX_DISK_DONE_AFFAIRS = 20` most recently updated items (`trimDiskBlackboardAffairs`) so disk projections and `GroupBlackboardDrawer` remain O(1).
3. **Delta Push, `L1.5` Handoff & Cross-Conversation Read Scope**:
   - `assembleBlackboardOutboundPrompt` (`mode="delta"`) appends `<group_affairs_delta>` + active `workflow.activeRun` stage; on adaptive epoch rollover (`resolveEpochRolloverPolicy` in [Shard 09](09-companion-distiller-rolling-epochs-and-peer-awareness.md)) or harness switch, `EpochHandoffPacket` inserts **`L1.5 Active Affairs & Workflow Run`** between `L1` and `L2`.
   - Same-`cwd` partners may call read-only `board_read({ conversationId, fields, excludeFields, preset })` across sibling conversations; cross-`cwd` reads require `@default` or `mbot-control`.

---

## 5. Projection Presets Reference (`blackboard-projection.ts`)

| Preset | Included Fields | Primary Consumer |
| :--- | :--- | :--- |
| `affairs_only` | `conversationId`, `leaseEpoch`, `boardRevision`, `updatedAt`, `affairs.{inProgress,awaitingVerify,todo}`, `workflow.activeRun` | MBot (`@default`) DM status check & workflow authoring |
| `worker_brief` | `conversationId`, `digests.workspace`, `affairs.inProgress`, `entries.{entrySeq,topic,affairId,companionUnderstanding,touchedFiles}` | Execution workers / managed harnesses |
| `verifier_audit` | `conversationId`, `digests.workspace`, `affairs.{inProgress,awaitingVerify}`, `entries.{entrySeq,topic,affairId,userRequest,touchedFiles}` | Independent verifiers (`userRequest.raw` grounding) |
| `distiller` | `conversationId`, `leaseEpoch`, `boardRevision`, `digests`, `affairs.{inProgress,awaitingVerify,todo}`, `entries.{entrySeq,actorId,topic,summary,fact,inferredIntent,affairId}` | Companion distiller |
| `compact` | `digests`, active `affairs`, `workflow.activeRun`, minimal `entries` headers | Low-token group status sync |
| `full` | All top-level fields (`digests`, `affairs`, `workflow`, `entries`, `cursors`) | Full audit / `blackboard.json` |

---

## 6. HTTP REST & `mbot-runtime` Surface

| Surface | Path / Symbol | Contract & Scope |
| :--- | :--- | :--- |
| **Blackboard & Affairs REST** | `buildBlackboardRoutes` (`packages/daemon-server/src/http/blackboard-routes.ts`) | `GET /api/conversations/:id/blackboard`, `PATCH /api/conversations/:id/blackboard/affairs` (`ADD \| UPDATE \| DONE \| DROP`), `POST .../deliverables`, `POST .../evidence` |
| **Workflow REST** | `buildWorkflowRoutes` (`packages/daemon-server/src/http/workflow-routes.ts`) | `GET /api/conversations/:id/workflow` (read-only snapshot) and `POST /api/conversations/:id/workflow/runs/:runId/control` (`pause \| resume \| skip \| abort`) |
| **Runtime `mbot_codemode` Tools** | `board-tools.ts`, `workflow-tools.ts`, `control-tools.ts` (`packages/agent-bridge/src/codemode/`) | Exposes `board_read`, `board_page`, `board_search`, `board_raw`, `workflow_activate`, `workflow_advance`, `workflow_control`, and `mbot_upsert_workflow` inside the static `mbot_codemode` sandbox |

## 7. Verification

Run targeted verification:

```bash
npm --prefix packages/daemon-server run typecheck && node --test --test-timeout=60000 packages/daemon-server/tests/t34-*.test.ts packages/daemon-server/tests/t35-*.test.ts packages/daemon-server/tests/t177-*.test.ts
```
