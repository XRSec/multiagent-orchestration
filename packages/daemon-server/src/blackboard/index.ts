/**
 * Purpose: Barrel entrypoint for SQLite Group Blackboard store, perception, compact + learn, companion distiller, epochs, and resolvers.
 * Context: Re-exports Phase 7 Module B and Phase 8 blackboard services, stores, and types.
 * Exports/Usage: Import GroupBlackboardStore, EpochStore, SessionIdResolver, BlackboardTransactionDispatcher, CompanionDistillerService, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export * from './types.ts';
export {
  extractMessageActorAttribution,
  formatActorAttributionLabel,
  isPersonalDigestPatch,
  filterDigestPatchesForActorIsolation,
  stripHostPredictionFromInferredIntent,
  sanitizeBeat2PayloadForActorIsolation,
  sanitizeBeat1ForActorIsolation,
  buildActorIsolationPromptAddendum,
  formatPerceivedIntentForActor,
  type ActorAttributionFallback,
  type MessageActorAttribution,
} from './actor-isolation-guard.ts';
export {
  normalizeWorkspaceRoot,
  resolveConversationCwd,
  defaultDigestPrefixForScope,
  inferDigestScopeType,
  type ListDigestsQueryOptions,
} from './workspace-scope-helper.ts';
export {
  GroupBlackboardStore,
  type BlackboardProjectionExtras,
  type BlackboardProjectionExtrasProvider,
  type ConversationDistillMode,
  type ExtendedAppendBlackboardEntryInput,
  type ExtendedBlackboardEntryRecord,
  type PeerActivityIndexItem,
  type QueryPeerActivityParams,
} from './group-blackboard-store.ts';
export {
  GroupAffairsStore,
  type ApplyAffairPatchesResult,
} from './group-affairs-store.ts';
export {
  MAX_PAYLOAD_BOT_SUMMARY_CHARS,
  MAX_PAYLOAD_USER_RAW_CHARS,
  parseBeat1Understanding,
  parseAffairPatches,
  parseBeat2MultiItems,
  persistBeat2RichEntries,
  type Beat2DistilledItem,
  type PersistBeat2RichEntriesInput,
  type PersistBeat2RichEntriesResult,
} from './companion-multi-item.ts';
export {
  MAX_DISK_DONE_AFFAIRS,
  trimDiskBlackboardAffairs,
  projectBlackboardPayload,
  buildProjectedEntry,
  parseFieldsQueryParam,
} from './blackboard-projection.ts';
export {
  MAX_PERCEIVED_INTENT_TOKENS,
  DEFAULT_HOT_LEASE_TTL_MS,
  estimateTokenCount,
  capToTokenBudget,
  shouldBypassL0Perception,
  distillPreTurnIntent,
  assembleBlackboardOutboundPrompt,
  buildToolFootprintDigest,
  recordPostTurnEntry,
  type BypassGateInput,
  type BypassGateResult,
  type PerceptionPartnerInfo,
  type L0PerceptionContext,
  type L0DistillerOutput,
  type L0DistillerFn,
  type DistillPreTurnInput,
  type PreTurnPerceptionResult,
  type AssembleOutboundPromptInput,
  type AssembleOutboundPromptResult,
} from './perception-distiller.ts';
export {
  MAX_ACTIVE_GROUP_STATE_DIGESTS,
  isMechanicalFoldedDigest,
  buildDistilledFoldSummary,
  buildGroupDigestConsolidationPatches,
} from './digest-consolidator.ts';
export {
  BLACKBOARD_HIGH_WATERMARK,
  BLACKBOARD_FOLD_COUNT,
  BLACKBOARD_KEEP_COUNT,
  compactAndLearn,
  type CompactLearnDistillContext,
  type CompactLearnDistillerFn,
  type CompactAndLearnInput,
  type CompactAndLearnResult,
} from './compact-learn.ts';
export {
  DISTILL_TRIM_PASS_THROUGH_CHARS,
  DISTILL_TRIM_HEAD_CHARS,
  DISTILL_TRIM_MID_CHARS,
  DISTILL_TRIM_TAIL_CHARS,
  DISTILL_TRIM_MIN_LOG_RUN_LINES,
  trimMessageForDistiller,
  type TrimmedDistillMessage,
} from './message-trimmer.ts';
export {
  DISTILL_PRE_TURN_TIMEOUT_MS,
  COMPANION_TOKEN_WATERMARK,
  EPOCH_SOFT_PREWARM_TOKENS,
  EPOCH_HARD_ROLLOVER_TOKENS,
  EPOCH_TAIL_VERBATIM_TURNS,
  shouldDistillConversation,
  appendCompanionBriefToUserPrompt,
  CompanionSessionQueue,
  CompanionDistillerService,
  type CompanionBriefResult,
  type CompanionSessionTurnInput,
  type CompanionSessionTurnOutput,
  type CompanionSessionRunner,
  type Beat1PreTurnInput,
  type Beat2DistilledPayload,
  type Beat2PostTurnInput,
  type CompanionDistillerOptions,
} from './companion-distiller.ts';
export {
  COMPANION_SYSTEM_PROMPT,
  parseCompanionOutput,
  parseDigestPatches,
  type Beat2PromptContext,
  type ParsedCompanionOutput,
} from './companion-distiller-prompts.ts';
export {
  CompanionSessionStore,
  type CompanionSessionRecord,
} from './companion-session-store.ts';
export {
  BrokerCompanionSessionRunner,
  type BrokerCompanionSessionRunnerOptions,
} from './companion-session-runner.ts';
export {
  EpochStore,
  type SessionEpochStatus,
  type SessionEpochRecord,
  type RotateEpochInput,
} from './epoch-store.ts';
export {
  EPOCH_HANDOFF_AFFAIR_STALE_MS,
  EPOCH_HANDOFF_MAX_L15_AFFAIRS,
  buildL15HandoffLines,
  type BuildL15HandoffOptions,
} from './affair-handoff-helper.ts';
export {
  EPOCH_HANDOFF_MAX_L1_STAGE_PINS,
  EPOCH_HANDOFF_MAX_L1_TOTAL_CHARS,
  EPOCH_HANDOFF_MAX_MANAGED_RUNS,
  EPOCH_HANDOFF_MAX_L2_MILESTONES,
  EPOCH_HANDOFF_MAX_L3_TURN_CHARS,
  EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS,
  buildEpochHandoffPacket,
  formatEpochHandoffPrompt,
  type EpochHandoffMeta,
  type EpochHandoffTurn,
  type EpochHandoffPacket,
  type BuildEpochHandoffInput,
} from './handoff-packet.ts';
export {
  SessionIdResolver,
  type ResolvedParticipantSession,
} from './session-id-resolver.ts';
export {
  BlackboardTransactionDispatcher,
  type BlackboardTransactionSender,
  type BlackboardTransactionInput,
  type BlackboardTransactionResult,
  type BlackboardTransactionDispatcherOptions,
} from './transaction-dispatcher.ts';
export {
  PartnerMemoryStore,
  formatPartnerMemoryTailBlock,
  appendPartnerMemoryToUserPrompt,
  type PartnerMemoryScopeKind,
  type PartnerMemoryCategory,
  type PartnerMemoryStatus,
  type PartnerMemoryRecord,
  type UpsertPartnerMemoryInput,
  type ListPartnerMemoriesInput,
} from './partner-memory-store.ts';
export {
  projectPartnerDmMemoryMarkdown,
  projectPartnerGroupPrivateMemoryMarkdown,
  projectGroupSharedMemoryMarkdown,
  cleanupConversationMemoryFiles,
  cleanupPartnerMemoryFiles,
  type ProjectPartnerDmMemoryInput,
  type ProjectPartnerGroupPrivateMemoryInput,
  type ProjectGroupSharedMemoryInput,
} from './partner-memory-projection.ts';
export {
  appendScopedPartnerMemoryTail,
  type ConversationScopeLookup,
  type AppendScopedPartnerMemoryTailInput,
} from './partner-memory-injection.ts';
export {
  MemoryScribeService,
  buildMemoryScribePrompt,
  extractFallbackMemoryCandidates,
  parseMemoryScribeOutput,
  type MemoryScribeTurnInput,
  type MemoryScribeCandidate,
  type MemoryScribeRunnerFn,
  type MemoryScribeResult,
  type MemoryScribeOptions,
} from './memory-scribe.ts';
export {
  RELAY_MAX_USER_NOTE_CHARS,
  RELAY_MAX_AFFAIRS,
  RELAY_MAX_AFFAIR_LINE_CHARS,
  RELAY_MAX_MEMORIES,
  RELAY_MAX_MEMORY_LINE_CHARS,
  RELAY_MAX_RECENT_TURNS,
  RELAY_MAX_TURN_CHARS,
  RELAY_MAX_TOTAL_TURNS_CHARS,
  RelayHandoffService,
  parseRelaySlashCommand,
  buildRelayTransferPacket,
  formatRelayInboundPrompt,
  type ParsedRelayCommand,
  type RelayTurnRecord,
  type RelayTransferPacket,
  type BuildRelayTransferPacketInput,
  type RelayDeliverySinkFn,
  type RelayExecuteInput,
  type RelayExecutionResult,
} from './relay-handoff-service.ts';
