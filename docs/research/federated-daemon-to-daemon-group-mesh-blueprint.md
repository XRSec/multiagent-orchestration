---
doc_id: FEDERATED-DAEMON-GROUP-MESH-BLUEPRINT
status: CURRENT
version: 1.0.0
last_verified: 2026-12-14
language: en-US
---

# MBot Federated Daemon-to-Daemon Group Mesh (`T163`–`T167`)

> **Executive Summary**: Enables two or more full MBot Daemon instances to collaborate inside a single shared group chat where every human and every mounted local Agent participates as a first-class peer. The inviting Host's public URL acts solely as the authoritative room ledger and WebSocket signaling hub, while each peer's Agents execute strictly on their owner's physical machine with symmetric cross-node `Downgrade-to-Ask` execution guards and strict actor-isolated personal memory / behavior prediction.

---

## 1. Core Architectural Invariants

1. **Room Ledger vs. Compute Separation**:
   - The inviting node (`role: 'host'`) is the single source of truth (SSOT) for room `stream_seq`, message ordering, and shared blackboard state.
   - Joining nodes (`role: 'peer'`) require **zero public IP / zero inbound ports**: they establish an authenticated outbound WebSocket tunnel (`wss://<hostPublicBaseUrl>/api/federation/ws`) to the Host, mirror messages incrementally via `afterSeq`, and run their own local Agents via their own local `SessionRunnerBroker`.
2. **Cryptographic Node & Actor Identity (Ed25519)**:
   - Each Daemon generates a persistent Ed25519 keypair (`<stateDir>/node-identity.json`, `0600`). `nodeId = 'node_' + sha256(spki).slice(0, 12)`.
   - Every cross-node envelope (`message_submit`, `partner_mount`, `agent_wake`, `agent_progress`, `agent_reply`) carries `{ envelopeId, senderNodeId, sentAt, nonce, signature }` verified against the peer's registered public key (`±5 min` skew + nonce LRU anti-replay).
   - Human actors resolve to `human:<nodeId>`; mounted Agents resolve to `agent:<partnerId>@<nodeId>`.
3. **Zero-Collision Mention Routing & Disambiguation**:
   - Bare `@partnerId` resolves directly when unique across all room agents (local + remote).
   - Qualified `@partnerId@nodeAlias` / `@partnerId@nodeId` disambiguates colliding partner IDs (e.g. `@lead-code@xr` vs `@lead-code@alice`).
   - Cross-node `PartnerMentionRelay` preserves `maxHops = 2` anti-loop budget across Daemon boundaries.
   - Inspired by Cindy (`bot-group-owner-and-teammate-membership.md`), kicking/revoking a peer node atomically closes its WS link and unmounts all Agents owned by that peer.
4. **Symmetric Physical-Host Execution Security (`Downgrade-to-Ask`)**:
   - Execution permissions are ALWAYS enforced by the Daemon physically hosting the Agent, never by the remote caller:
     - `callerNodeId === localNodeId`: normal local `permissionMode` (e.g. `bypass`).
     - `callerNodeId !== localNodeId`: governed by per-peer `crossNodePolicy`:
       - `'downgrade_to_ask'` (default): read-only tools may proceed, while mutating/shell tools (`write_file`, `edit_file`, `run_command`, `bash`, destructive MCP) MUST downgrade to interactive `ask` approval on the Agent owner's UI with `[跨机触发 · 来自 <peerName>]` badge.
       - `'read_only_only'`: hard-reject mutating/shell tool calls.
       - `'trust_peer'`: explicit opt-in full-auto for trusted co-developers.
   - **Zero Trajectory Leak**: Full tool call arguments, local file contents, and internal thinking stay strictly in the executing node's private SQLite; only final reply text + compact `processSummary` (`filesRead`, `commandsRun`, `label`) cross the wire.
5. **Dual-Track Distillation & Behavior Prediction Subject/Stimulus Split**:
   - **Group Context Distillation (Shared)**: Preserves all humans and all nodes' agents with explicit attribution (`[Host: <name>]`, `[Peer: <name>]`, `[Agent: <partner>@<node>]`) in `S-*` / `W-*` / `A-*` entries so causal history never breaks.
   - **Personal Memory & `U-*` / `G-*` Digests (Host-Only)**: Deterministically gated on `actor.isLocalHost === true`. Both `MemoryScribeService` and `CompanionDistiller` digest patch application MUST drop/skip personal preference writes from remote peers (`actor.isLocalHost === false`).
   - **Behavior Prediction (`预测下步` / `perceivedIntent`)**: Local human (`isLocalHost === true`) is the sole target variable $Y$; remote peers (`isLocalHost === false`) and remote agents are strictly external environmental stimulus $X_{\text{env}}$. Symmetric on both Host and Peer nodes.

---

## 2. Hotspot-Safe Module Layout (All Non-Test Files `<= 500L`)

- **Do NOT bloat existing 485L–498L hotspots** (`db/schema.ts`, `db/sqlite-store.ts`, `daemon-http-server.ts`, `conversation-coordinator.ts`, `scope-turn-handler.ts`, `contracts.ts`, `companion-distiller.ts`, `SidebarPane.tsx`, `types/index.ts`).
- Self-bootstrapping backend package: `packages/daemon-server/src/federation/` (reuses existing `ws ^8.23.2`, `zod`, `node:crypto`, and `node:sqlite` WAL DB with `CREATE TABLE IF NOT EXISTS`).
- Dedicated frontend feature package: `packages/web-ui/src/features/federation/` + `packages/web-ui/src/api/federationClient.ts`.