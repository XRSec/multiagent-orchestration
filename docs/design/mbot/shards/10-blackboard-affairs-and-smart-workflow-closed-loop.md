---
doc_id: DOCS-DESIGN-MBOT-SHARD-10
status: CURRENT
version: 1.0.0
last_verified: 2026-12-07
language: en-US
---

# Shard 10: Four-Layer Group Blackboard, `affairs` Bus, Concurrency Control & Lead-Activated Workflow Closed Loop

Parent router: [../INDEX.md](../INDEX.md). Extends [Shard 08](08-compute-lease-blackboard-and-codemode-mcp.md) and [Shard 09](09-companion-distiller-rolling-epochs-and-peer-awareness.md) with the Track T34 + T35 production closed-loop architecture connecting **Companion Distiller**, **Group Lead**, **Workers / Managed Harnesses**, **Independent Verifiers**, **Workflow Execution**, and **Affair-Aware Compaction**.

> **Design Laws**:
> 1. **Single Authoritative Store + Read-Only JSON Projection**: SQLite WAL (`group_blackboard_entries`, `group_blackboard_affairs`, `group_workflows`, `group_workflow_runs`, `group_blackboard_digests`) is the sole write authority; `.mbot/groups/<convId>/blackboard.json` is an atomic derived projection.
> 2. **Zero Visual Workflow Editor**: Workflow definitions are authored/edited programmatically by authorized MBot (`@default` via `mbot-control`); Web UI renders read-only progress and lightweight runtime controls only (`WorkflowProgressStrip.tsx`, `GroupAffairsSection.tsx`).
> 3. **Byte-0 Prefix Cache Preservation**: All blackboard/affairs/workflow/control tools stay inside the single static `mbot-runtime` `codemode` tool (`top-level tool schema count = 1`); per-turn state updates append strictly at the user message tail (`mode="delta"`).

---

## 1. Four-Layer Data Model

| Layer | SQLite Carrier | Semantic Role | Lifecycle & Retention |
| :--- | :--- | :--- | :--- |
| **L0 — Immutable Raw Truth** | `messages` | Verbatim user and partner text; never mutated | Permanent; referenced via `rawMessageId` for lossless `board_raw` / Verifier audit |
| **L1 — Atomic Split Entries** | `group_blackboard_entries` (`E-<seq>.<sub>`) | Multi-intent user messages split into atomic `{}` records carrying `topic`, `userRequest`, `companionUnderstanding`, `botReply`, `touchedFiles`, `affairId` | Hot unarchived window; **protected from compaction while referenced by any active affair** |
| **L2 — Live Coordination State** | `group_blackboard_affairs` (`A-<n>`) + `group_workflow_runs` | Authoritative ledger of what is `todo`, `in_progress`, `awaiting_verify`, `done`, or `dropped`, linked to active workflow stage, owner, assignee, `deliverables`, `evidence`, and orthogonal `verdict` | Mutated via CAS optimistic concurrency (`revision`) and write-ownership checks |
| **L3 — Semantic Digests** | `group_blackboard_digests` (`G-*`, `W-*`, `S-*`, `U-*`) | Cross-turn durable laws: global user preferences (`G`), workspace/repo invariants (`W`), verified milestones (`S`), group constraints (`U`) | Updated via `ADD` / `SUPERSEDE` / `REVOKE`; folded from archived entries and completed affairs |

### Atomic Multi-Intent Splitting Bound (`MAX_SPLIT_ITEMS = 5`)
- Beat 2 distillation splits a compound user turn into up to **`MAX_SPLIT_ITEMS = 5`** atomic `{}` entries (`E-<seq>.0 .. E-<seq>.4`) and corresponding `affairs.todo` records.
- If a single message exceeds 5 items, items beyond the cap are consolidated under one parent `affair` with a compact checklist in `outcome`/notes to prevent `affairs.todo` fragmentation.

---

## 2. Write Ownership & Optimistic Concurrency Control (OCC)

Concurrent LLM writers (Companion Beat 2, Lead, Workers, Verifiers) produce silent lost updates without write-ownership boundaries and version checks.

### Role Read/Write Matrix

| Role | Default Read Projection | Permitted Writes | Hard Forbidden Writes |
| :--- | :--- | :--- | :--- |
| **Companion Distiller** (`companion_distiller`) | `preset: "distiller"` (omits verbose `entries.botReply` & stale `corrections`) | L1 atomic `entries`, `companionUnderstanding`, L3 `digests` (`G/W/S/U`), `ADD` new `affairs.todo` | **MUST NOT** overwrite `status`/`stage`/`assignee`/`workflowRunId`/`verdict` of an active (`in_progress`/`awaiting_verify`) Lead-owned affair |
| **Group Lead** (`role: "lead"` / main agent) | `affairs` + `workflow.activeRun` + delta `entries` (`seq > cursor`) | `workflow_activate`, `workflow_advance`, `workflow_control`, assign/claim `affairs`, finalize `done` after verification | Cannot mutate verbatim `messages` or self-approve permissions |
| **Worker / Managed Subagent** (`subagent` / specialist) | `preset: "worker_brief"` (target `affair` + `entries.companionUnderstanding` + `digests.workspace`; omits unrelated group chatter & long `botReply`) | Append structured `DeliverableReceipt` to `affair.deliverables`, transition `in_progress -> awaiting_verify` | **MUST NOT** set `verdict: "passed"` or `status: "done"`; hard-blocked from `workflow_activate` and `mbot-control` |
| **Independent Verifier** (`lo-verifier` / auditor) | `preset: "verifier_audit"` (target `affair` + `deliverables` + **verbatim `entries.userRequest.raw`** + `digests.workspace`) | Set orthogonal `verdict` (`passed` / `failed`) and append `evidence` (exit codes, file:line citations) | Zero code edits; cannot alter `userRequest` |
| **MBot Admin** (`@default` / `mbot-control`) | Cross-conversation `board_read({ conversationId, fields })` (`preset: "affairs_only"`) | Author/update declarative `group_workflows` definitions (`mbot_upsert_workflow`), manage partners & non-secret settings | Never exposes plaintext secrets or `respond_permission` |

### CAS Revision & 3-Way Orthogonal Merge (`group-affairs-store.ts`)
- Every row in `group_blackboard_affairs` carries `revision INTEGER NOT NULL DEFAULT 1`, incremented atomically on every mutation.
- `AffairPatch` accepts optional `expectedRevision?: number` and `actorRole?: 'companion' | 'lead' | 'worker' | 'verifier' | 'admin'`.
- **Conflict Resolution**:
  1. If `expectedRevision` matches current `revision`: apply patch and increment `revision`.
  2. If `expectedRevision < currentRevision` and the patch touches **orthogonal fields only** (e.g., Companion appending `fromEntries` while Lead updated `stage`/`assignee`): perform deterministic 3-way merge without failing.
  3. If the same field was mutated concurrently: fail closed with `REVISION_CONFLICT` (`409`) returning the latest `BlackboardAffairRecord` so the caller re-reads and retries cleanly.

---

## 3. Orthogonal Quality Verdict & Direct Worker Deliverable Receipts

Execution status (`status`) and verification verdict (`verdict`) are strictly orthogonal axes:

- **`status`**: `'todo' | 'in_progress' | 'awaiting_verify' | 'done' | 'dropped'`
- **`verdict`**: `'pending' | 'passed' | 'failed'`
- **`deliverables`**: `Array<{ actorId, runId?, summary, files: string[], checks: string[], unresolvedRisks?: string[], recordedAt }>`
- **`evidence`**: `Array<{ verifierId, verdict: 'passed' | 'failed', summary, checks: string[], failedCriteria?: string[], recordedAt }>`

### Eliminating Double-Telephone Loss (Direct Worker Receipt)
1. `spawn_harness` accepts optional `affairKey?: string`.
2. When a Broker-managed child harness bound to `affairKey` completes, `ManagedHarnessManager` deterministically attaches a `DeliverableReceipt` (compact summary, `touchedFiles`, run status/exit info) to `affair.deliverables` and advances `in_progress -> awaiting_verify` (or attaches `evidence` when role is verifier).
3. Lead reviews the structured receipt on the blackboard instead of re-reading raw logs or re-narrating worker output for Beat 2 distillation.

---

## 4. Five-Stage Closed Loop

1. **Ingress & Companion Beat 1 (`<= 2800ms` fail-open)**: `trimMessageForDistiller` normalizes large messages; 1:1 zero-tool AGY `companion_distiller` emits `normalized`, `corrections`, `anchors`, and optional `<companion_brief>` appended at the user message tail without rewriting verbatim text.
2. **Lead Triage & Smart Workflow Activation**:
   - Simple Q&A or explicit direct `@specialist` stays in clean direct chat (`workflow = null`, zero UI clutter).
   - Complex multi-stage tasks cause Lead to call `workflow_activate`, linking `workflowRunId` + `stageId` into `affairs.inProgress` and emitting SSE `workflow_updated` to surface `WorkflowProgressStrip`.
3. **Scoped Worker Execution**: Specialists / managed harnesses pull `preset: "worker_brief"` and write structured `deliverables` back to the bound `affairKey`.
4. **Independent Verification & Retry Loop**:
   - Verifier reads `preset: "verifier_audit"` (comparing `userRequest.raw` against `deliverables`) and records `verdict` + `evidence`.
   - `verdict: "passed"` -> `workflow_advance` completes the run and moves `affair` to `done`.
   - `verdict: "failed"` -> workflow stays `running`, loops back to the implementation stage with `failedCriteria` recorded (bounded retries), keeping `affair` in `in_progress`.
5. **Async Beat 2 Distillation & Affair-Aware Compaction**:
   - Beat 2 splits compound turns into atomic L1 entries (`<= 5`), adds untracked items to `affairs.todo` (never clobbering Lead's active `in_progress` state), and applies L3 `G/W/S/U` digest patches.

---

## 5. Affair-Aware Compaction, Delta Injection & Epoch Handoff (`L1.5`)

1. **Active-Affair Protection in `compactAndLearn` (`compact-learn.ts`)**:
   - At `BLACKBOARD_HIGH_WATERMARK = 36`, compaction scans unarchived entries in ascending order and **exempts any `E-<seq>` referenced in `fromEntries` of an active affair (`todo`, `in_progress`, `awaiting_verify`)**.
   - Only unreferenced entries or entries belonging to `done`/`dropped` affairs are folded into `S-*`/`U-*` digests and archived.
   - Completed `done` affairs beyond the recent 20-item retention window are periodically summarized into `S-*` milestones so active `affairs` stays compact.
2. **Delta Affairs Push (`perception-distiller.ts`)**:
   - In `assembleBlackboardOutboundPrompt`, `mode="delta"` appends a compact `<group_affairs_delta>` block listing only affairs updated since the partner's `lastTurnAtMs` (plus any active `workflow.activeRun` stage line), while `mode="snapshot"` injects active `inProgress`/`todo`/`awaiting_verify` affairs.
3. **Epoch Handoff `L1.5` (`handoff-packet.ts`)**:
   - On 250K-token rollover or harness switch, `EpochHandoffPacket` inserts **`L1.5 Active Affairs & Workflow Run`** between `L1 Verbatim Pins (G/W/S/U)` and `L2 Milestones (E-<seq>)`, ensuring Epoch `N+1` Turn 0 resumes mid-workflow without re-discovery.
4. **Cross-Conversation Read Scope Policy**:
   - **Same-`cwd` Read-Only Access**: Partners operating in the same workspace `cwd` may invoke read-only `board_read({ conversationId, fields, excludeFields, preset })` across sibling conversations sharing that `cwd`.
   - **Cross-`cwd` / Global Read Access**: Restricted to `@default` (MBot) and partners explicitly granted `mbot-control`, allowing DM-based orchestration of any project group's blackboard and workflow.

---

## 6. Projection Presets Reference (`blackboard-projection.ts`)

| Preset | Included Fields | Primary Consumer |
| :--- | :--- | :--- |
| `affairs_only` | `conversationId`, `leaseEpoch`, `boardRevision`, `updatedAt`, `affairs`, `workflow.activeRun` | MBot (`@default`) DM status check & workflow authoring |
| `worker_brief` | `conversationId`, `digests.workspace`, `affairs.inProgress`, `entries.{entrySeq,topic,affairId,companionUnderstanding,touchedFiles}` | Execution workers / managed harnesses (omits `botReply` & unrelated chatter) |
| `verifier_audit` | `conversationId`, `digests.workspace`, `affairs.{inProgress,awaitingVerify}`, `entries.{entrySeq,topic,affairId,userRequest,touchedFiles}` | Independent verifiers (enforces verbatim `userRequest.raw` grounding) |
| `distiller` | `conversationId`, `leaseEpoch`, `digests`, `affairs.{inProgress,todo}`, `entries.{entrySeq,actorId,topic,summary,fact,inferredIntent,affairId}` | Companion distiller (prevents recursive summary degradation) |
| `compact` | `digests`, active `affairs`, `workflow.activeRun`, minimal `entries` headers | Low-token group status sync |
| `full` | All top-level fields (`digests`, `affairs`, `workflow`, `entries`, `cursors`) | Full audit / `.mbot/groups/<id>/blackboard.json` |
