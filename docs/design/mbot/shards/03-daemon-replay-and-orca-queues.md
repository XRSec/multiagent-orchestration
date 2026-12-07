---
doc_id: MBOT-DESIGN-DAEMON-ORCA
status: CURRENT
version: 1.0.0
last_verified: 2026-12-02
language: en-US
---

# Shard 03: Detached Daemon Session Replay & Orca Orchestration Queues

Parent router: [../INDEX.md](../INDEX.md). Governs [../../../../packages/agent-bridge/src/daemon/](../../../../packages/agent-bridge/src/daemon/), [../../../../packages/agent-bridge/src/orchestration/](../../../../packages/agent-bridge/src/orchestration/), and [../../../../packages/agent-bridge/src/index.ts](../../../../packages/agent-bridge/src/index.ts).

## 1. Detached Session Persistence & Monotonic Replay (`DaemonSessionSupervisor`)

`DaemonSessionSupervisor` (`daemon/session-supervisor.ts`) owns active `HarnessSessionHandle` lifecycles independently of UI client connections so browser refreshes or desktop shell exits never abort running turns:
- `SessionEventReplayLog` stamps every `NormalizedTurnEvent` with a strictly monotonic `seq` (`1..N`) inside a bounded ring buffer and isolates subscriber exceptions.
- Reconnecting UI clients call `subscribeSession(sessionId, listener, { afterSeq })` to replay missed deltas atomically before receiving live turn events.
- `markDriftIfChanged` compares live session snapshots against recompiled partner snapshots to surface configuration drift without interrupting in-flight turns.

## 2. Orca-Style Inter-Partner Queue & Steer Hub (`PartnerOrchestrationHub`)

`PartnerOrchestrationHub` (`orchestration/partner-queue.ts`) enforces structured asynchronous delegation across partners without brittle regex text tags:
- **Caller Provenance Guard**: Rejects unattested callers (`attested: false`) and blocks nested subagents (`callerKind: "nested_subagent"`) from messaging the lead session directly.
- **Idle Wake vs. Busy FIFO Queue**: Wakes idle partners immediately (`wakeKind: "resumed"`) and enqueues messages in per-partner FIFO order when busy, returning `DelegationReceipt` with `otherQueuedPreviews`.
- **Queue Mutation & Steer Promotion**: Supports `updateQueuedMessage`, `cancelQueuedMessage`, `moveQueuedMessage`, adjacent-only `mergeQueuedMessages`, `steerQueuedMessage` (falling back cleanly on `STEER_UNSUPPORTED`), and `interruptPartner` (pausing queue drain until explicit resume and appending `(Queue note: ...)` when sibling items remain).
