/**
 * Purpose: Barrel exports for @multiagent/daemon-server storage inventory, orphan GC, and prune maintenance modules.
 * Context: Provides unified imports for HTTP maintenance routes and conversation permanent-delete cleanup.
 * Exports/Usage: Export inspectStorageInventory, runStoragePrune, cleanupOrphanClaudeArtifacts, and deleted-session GC helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export {
  cleanupOrphanClaudeArtifacts,
  DEFAULT_CLAUDE_ARTIFACT_MIN_AGE_MS,
  isSafeArtifactSegment,
  removeClaudeToolResultsForSessions,
  resolveClaudeProjectsRoot,
  resolveStrictlyInsideDir,
  type CleanupOrphanClaudeArtifactsInput,
  type CleanupOrphanClaudeArtifactsResult,
  type OrphanClaudeArtifactCandidate,
} from './claude-orphan-gc.ts';
export {
  cleanupExclusiveDeletedSessionArtifacts,
  collectConversationExternalSessionIds,
  collectReferencedExternalSessionIds,
} from './deleted-session-gc.ts';
export {
  inspectSqliteFileSizes,
  inspectStorageInventory,
  type GroupDispatchJobsInventory,
  type ManagedHarnessRunsInventory,
  type MessagesInventory,
  type ProcessMemoryMetrics,
  type SqliteFileSizeMetrics,
  type StorageInventorySnapshot,
  type StreamEventsInventory,
  type TurnFileSnapshotsInventory,
} from './storage-inventory.ts';
export {
  runStoragePrune,
  type MediaBlobGcSummary,
  type MessageTrajectoryPruneSummary,
  type RunStoragePruneInput,
  type StoragePruneOptions,
  type StoragePruneResult,
  type StreamEventsPruneSummary,
  type TableRowPruneSummary,
  type VacuumPruneSummary,
} from './storage-prune.ts';
