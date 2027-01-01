/**
 * Purpose: Orchestrator barrel exports and unified MbotDaemonService fulfilling DaemonServiceFacade.
 * Context: Combines DaemonSqliteStore, PartnerSessionPool, ConversationCoordinator, and RoutineScheduler into one facade.
 * Exports/Usage: Export MbotDaemonService, ConversationCoordinator, PartnerSessionPool, and extractPartnerMentions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ../scheduler/index.ts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { DaemonSessionSupervisor, PartnerOrchestrationHub, SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter, HarnessId, ImageAttachment, McpServerSpec, PermissionPolicy, SessionLeasePolicy, SteerFallbackReason,
} from '@multiagent/agent-bridge/contracts';
import { checkImportedSkillUpdates, importDiscoveredPlugin as importDiscoveredPluginFn, importDiscoveredSkillEntry, importLocalCapabilitiesEntry, listDiscoveredPlugins as listDiscoveredPluginsFn, listDiscoveredSkillEntries, scanLocalCapabilities as scanLocalCapabilitiesFn, syncImportedSkillUpdate, upsertCapabilitySkillEntry, type CapabilityRegistryService } from '../capabilities/index.ts';
import { BrokerCompanionSessionRunner, CompanionDistillerService, CompanionSessionStore, type GroupBlackboardStore } from '../blackboard/index.ts';
import { SideQuestionService, type SideQuestionPromptExecutor } from '../blackboard/side-question-service.ts';
import type {
  BlackboardDigestRecord, BlackboardPageResult, CallbackDeliveryRecord, CallbackRegistrationResult, CapabilitiesSnapshot, CapabilityProbePaths, CastorProbeResult,
  ChatMessageRecord, CompactAndLearnResult, ContinueManagedHarnessOptions, ContinueManagedHarnessResult, ConversationBlackboardSnapshot, ConversationCompanionSnapshot, ListMessagesInput,
  ConversationExpertRuntimeSnapshot, ConversationQueueItem, ConversationRecord, CreateBlackboardDigestInput, CreateConversationInput, CreateRoutineInput,
  CreateTaskHandoffInput, CreateThreadInput, DaemonHealthSnapshot, DaemonServiceFacade, DaemonStopOptions, DaemonStreamEnvelope,
  DaemonWorkflowBlackboardFacade, DaemonGroupSettingsFacade, DeleteConversationResult, DeletePartnerResult, DiscoveredPluginsSnapshot, DiscoveredSkillSummary,
  DispatchJobsSnapshot, EmptyTrashResult, EngineRuntimeStatus, EnginesStatusSnapshot, ExecuteImportInput, ExecuteImportResult, ForkConversationInput,
  GroupWakeRecord, GroupWakeSteerResult, ImportAntigravityTokenInput, ImportAntigravityTokenResult, ImportCapabilitiesInput, ImportCapabilitiesResult,
  ImportClaudeConfigInput, ImportClaudeConfigResult, ImportPluginInput, ImportPluginResult, ListBundledGroupsResult, ListBundledPartnersResult,
  LocalCapabilityCandidate, LocalClaudeProviderSummary, ManagedHarnessRunRecord, MessageDispatchResult, ModelsCatalogResponse, MoveConversationQueueItemInput,
  OpenSourceSessionInput, OpenSourceSessionResult, PartnerDetailWithGrantsRecord, PatchBlackboardDigestInput, PermissionTicketRecord, PluginDiscoveryRoots,
  PostConversationMessageInput, PublishNotificationInput, PublishNotificationResult, QueueItemTargetInput, QueuePromoteOutcome, RegisteredPartnerRecord,
  RestartBrokerResult, RestoreBundledGroupsInput, RestoreBundledGroupsResult, RestoreBundledPartnersInput, RestoreBundledPartnersResult, RewindCommitInput,
  RewindCommitResult, RewindPreviewInput, RewindPreviewResult, RoutineRecord, SelfOwnedMcpServerEntry, SelfOwnedSkillDetail, SelfOwnedSkillSummary,
  SetDistillModeInput, SetDistillModeResult, SideQuestionInput, SideQuestionResult, SideQuestionStreamCallbacks, SkillPoolKind, SkillSyncUpdateResult,
  SkillUpdatesSnapshot, SourceSessionTrajectoryReader, SpawnManagedHarnessInput, SteerManagedHarnessOptions, SteerManagedHarnessResult, TaskHandoffRecord, TestCallbackRequest,
  TopicThreadRecord, UpdateConversationInput, UpdateConversationQueueItemInput, UpdateConversationRuntimeConfigInput, UpdateEnginePathsInput,
  UpdateRoutineInput, UpdateWorkbenchSettingsInput, UpsertCapabilityMcpInput, UpsertCapabilitySkillInput, UpsertPartnerWithGrantsInput, WorkbenchSettings,
} from '../contracts.ts';
import { createCallbackSubsystem, type CallbackService } from '../callbacks/index.ts';
import { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import { PendingQueueStore } from '../db/pending-queue-store.ts';
import { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { createAgyUsageRefresherForEngine, EngineService, type AgyUsageRefresher, type EngineServiceOptions } from '../engines/index.ts';
import type { ImportCandidateSummary, ImportSourceRoots } from '../imports/types.ts';
import { MemoryCurationSeeder, RoutineScheduler } from '../scheduler/index.ts';
import { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import { connectBrokerClient, createBrokerReconnectWatchdog, type BrokerReconnectWatchdog } from './broker-reconciler.ts';
import { ConversationCoordinator, extractPartnerMentions, type ConversationCoordinatorOptions } from './conversation-coordinator.ts';
import { ExpertRuntimeService } from './expert-runtime-service.ts';
import { GroupSettingsService } from './group-settings-service.ts';
import { HarnessCompletionWake, type HarnessCompletionWakeOptions } from './harness-completion-wake.ts';
import { IdleReleaseWatcher, type IdleReleaseSweepSummary } from './idle-release-watcher.ts';
import { ManagedHarnessManager, type ManagedHarnessManagerOptions } from './managed-harness-manager.ts';
import { NotificationService } from './notification-service.ts';
import { createDaemonControlBridgeFactory } from './mbot-control-bridge.ts';
import { BundledGroupSeeder } from './bundled-group-seeder.ts';
import { PartnerCrudService, type PartnerCrudServiceOptions } from './partner-crud-service.ts';
import { SourceSessionOpenerService, type SourceSessionOpenerServiceOptions } from './source-session-opener.ts';
import { PendingQueueRecovery, type PendingQueueRecoveryOptions } from './pending-queue-recovery.ts';
import { PartnerSessionPool, type PartnerSessionPoolOptions, type PooledScopeSession, type TurnCompletionResult } from './session-pool.ts';
import { buildDaemonHealthWithRuntime, restartRuntimeBroker } from './runtime-control-service.ts';
import { createDispatchSubsystem } from './dispatch-bridge-factory.ts';
import { type DispatchQueueService } from './dispatch-queue-service.ts';
import { recordWorkerReceiptFromRun } from './worker-receipt-bridge.ts';
import { wireWorkflowBlackboardService, type WorkflowBlackboardService } from './workflow-blackboard-service.ts';
import { MediaService } from '../media/index.ts';

export { BlackboardCoordinator, type BlackboardCoordinatorOptions } from './blackboard-coordinator.ts';
export { createProjectionExtrasProvider, createWorkflowBlackboardFacade, createWorkflowRuntimeBridge, wireWorkflowBlackboardSubsystem, type CreateWorkflowBlackboardFacadeOptions, type WorkflowRuntimeBridge } from './workflow-blackboard-facade.ts';
export { WorkflowBlackboardService, BoardCrossCwdForbiddenError, assertBoardReadScopeAllowed, wireWorkflowBlackboardService, type WorkflowBlackboardServiceOptions } from './workflow-blackboard-service.ts';
export { recordWorkerReceiptFromRun, recordManagedHarnessReceipt, isVerifierHarnessRun, type WorkerReceiptBridgeInput, type RecordManagedHarnessReceiptInput } from './worker-receipt-bridge.ts';
export { RuntimeMcpHost, createBlackboardReader, deriveRuntimeSessionToken, type RuntimeMcpHostOptions } from './runtime-mcp-host.ts';
export { ConversationCoordinator, extractPartnerMentions, type ConversationCoordinatorOptions } from './conversation-coordinator.ts';
export { ConversationHistoryService, type ConversationHistoryServiceOptions } from './conversation-history-service.ts';
export { WorkspaceSnapshotService } from './workspace-snapshot-service.ts';
export { ExpertRuntimeService, type ExpertRuntimeServiceOptions } from './expert-runtime-service.ts';
export { GroupSettingsService, type GroupSettingsServiceOptions } from './group-settings-service.ts';
export { GroupWakeCoalescer, buildCoalescedCatchupPrompt, isTrueMultiMemberGroupChat, type GroupWakeEntry } from './group-wake-coalescer.ts';
export { GroupWakeService, type GroupWakeServiceOptions } from './group-wake-service.ts';
export { HarnessCompletionWake, type HarnessCompletionWakeOptions } from './harness-completion-wake.ts';
export { ManagedHarnessManager, type ManagedHarnessManagerOptions } from './managed-harness-manager.ts';
export { BundledPartnerSeeder, type BundledPartnerSeederOptions } from './bundled-partner-seeder.ts';
export { BundledGroupSeeder, buildBundledConversationId, resolveBundledGroupCwd, type BundledGroupSeederOptions } from './bundled-group-seeder.ts';
export { SEEDED_ROUTINES_LEDGER_FILE, seedBundledGroupRoutines, type BundledRoutineSchedulerHook, type SeedBundledGroupRoutinesOptions, type SeededBundledRoutinesLedger } from './bundled-group-routine-helper.ts';
export * from './group-workspace-dir.ts';
export { PartnerCrudService, type PartnerCrudServiceOptions } from './partner-crud-service.ts';
export { SourceSessionOpenerService, type SourceSessionOpenerServiceOptions } from './source-session-opener.ts';
export { PendingQueueRecovery, type PendingQueueRecoveryOptions } from './pending-queue-recovery.ts';
export { IdleReleaseWatcher, type IdleReleaseSweepSummary } from './idle-release-watcher.ts';
export { NotificationService, type NotificationServiceOptions } from './notification-service.ts';
export { ActiveSessionsExistError, buildBrokerHealthSnapshot, buildDaemonHealthWithRuntime, countActiveRuntimeSessions, enrichDaemonHealth, resolveDaemonLogPath, resolveDaemonVersion, restartRuntimeBroker, scheduleDaemonReload, type RuntimeControlDeps } from './runtime-control-service.ts';
export { PartnerSessionPool, type DispatchScopeInput, type PartnerSessionPoolOptions, type PooledScopeSession, type TurnCompletionResult } from './session-pool.ts';
export { persistInterruptedTurnIfNeeded, type PersistInterruptedTurnInput, type TurnInterruptReason } from './interrupted-turn-helper.ts';
export { DispatchJobStore, findConflictingJobs, normalizeLeasePath, pathsOverlap } from '../blackboard/dispatch-job-store.ts';
export { DispatchQueueService, type DispatchQueueServiceOptions } from './dispatch-queue-service.ts';
export { VerifyLockManager, type VerifyLockManagerOptions } from './verify-lock.ts';
export { createDispatchSubsystem, type CreateDispatchSubsystemDeps, type DispatchSubsystem } from './dispatch-bridge-factory.ts';
export { isProtectedPath, parseRmArgs, parseRmdirArgs, runSafeRm, runSafeRmdir, stripTrailingSlashes, type ParsedRmArgs, type ParsedRmdirArgs, type SafeRmDeps } from './safe-rm-cli.ts';
export { getFederationAttachmentForFacade, getFederationServiceForFacade, getFederationServiceForStore } from '../federation/index.ts';
export { materializeSafeRmShim, mergeSafeRmShimEnv, prependPathDir, type MaterializedSafeRmShims } from './safe-rm-shim.ts';
export { buildGroupRoleCharterBlock, buildWaveSettledLeadGuidance, buildWorkerQuestionLeadGuidance, resolveGroupAutonomyPolicy, resolveSessionUserQuestionPolicy } from './group-autonomy-charter.ts';
export { WORKER_ASK_LEAD_FORBIDDEN_CODE, attachWorkerAskLeadBinding, buildWorkerAskLeadToolsApi, maybeAttachWorkerAskLeadBinding } from './worker-ask-lead-binding.ts';

export interface MbotDaemonServiceOptions {
  dbPath?: string;
  store?: DaemonSqliteStore;
  partnersRootDir: string;
  workspaceRoot: string;
  stateDir?: string;
  bundledPartnersDir?: string;
  bundledGroupsDir?: string;
  seedOptionalBundled?: boolean;
  compiledRootDir?: string;
  sharedSkillsRootDir?: string;
  sharedMcpPool?: Record<string, McpServerSpec>;
  registerAgentsJson?: 'workspace' | 'custom' | 'none';
  customAgentsJsonPath?: string;
  adapters?: Partial<Record<HarnessId, HarnessAdapter>>;
  daemon?: DaemonSessionSupervisor;
  orchestration?: PartnerOrchestrationHub;
  brokerMode?: 'auto' | 'in-process';
  brokerClient?: SessionRunnerBrokerClient;
  brokerCliPath?: string;
  brokerEnv?: Record<string, string>;
  importSourceRoots?: ImportSourceRoots;
  engineServiceOptions?: Omit<EngineServiceOptions, 'stateDir' | 'workspaceRoot'>;
  capabilityProbePaths?: CapabilityProbePaths;
  pluginDiscoveryRoots?: PluginDiscoveryRoots;
  sessionLeasePolicy?: Partial<SessionLeasePolicy>;
  permissionPolicy?: PermissionPolicy;
  keepDaemonAlive?: boolean;
  autoStartScheduler?: boolean; autoStartAgyUsageRefresher?: boolean;
  tickIntervalMs?: number;
  idleReleaseScanIntervalMs?: number;
  idleReleaseNow?: () => number;
  enforceClaudeAvailability?: boolean;
  sideQuestionExecutor?: SideQuestionPromptExecutor;
  callbackRetryDelaysMs?: readonly number[]; callbackSettleDebounceMs?: number;
}

const resolveSeedOptionalBundled = (o: MbotDaemonServiceOptions): boolean =>
  o.seedOptionalBundled ?? (o.stateDir !== undefined || o.dbPath !== undefined || o.bundledPartnersDir !== undefined || o.bundledGroupsDir !== undefined);

export class MbotDaemonService implements DaemonServiceFacade {
  readonly store: DaemonSqliteStore;
  readonly coordinator: ConversationCoordinator;
  readonly sessionPool: PartnerSessionPool;
  readonly workflowBlackboard: WorkflowBlackboardService;
  readonly groupSettings: DaemonGroupSettingsFacade;
  readonly bundledGroups: BundledGroupSeeder;
  readonly media: MediaService;
  readonly scheduler: RoutineScheduler; readonly memoryCuration: MemoryCurationSeeder;
  readonly engineService: EngineService; readonly agyUsageRefresher: AgyUsageRefresher;
  readonly managedHarnessStore: ManagedHarnessStore; readonly managedHarnessManager: ManagedHarnessManager;
  readonly pendingQueueStore: PendingQueueStore; readonly pendingQueueRecovery: PendingQueueRecovery;
  readonly harnessCompletionWake: HarnessCompletionWake;
  readonly idleReleaseWatcher: IdleReleaseWatcher;
  readonly notificationService: NotificationService;
  readonly dispatchQueueService: DispatchQueueService;
  readonly callbackService: CallbackService;
  readonly #expertRuntime: ExpertRuntimeService;
  readonly #settingsStore: WorkbenchSettingsStore;
  readonly #partnerCrud: PartnerCrudService;
  readonly #sourceSessionOpener: SourceSessionOpenerService;
  readonly #sideQuestion: SideQuestionService;
  readonly #capabilityProbePaths?: CapabilityProbePaths;
  readonly #pluginDiscoveryRoots?: PluginDiscoveryRoots;
  readonly #ownsStore: boolean;
  readonly #seedOptionalBundled: boolean;
  readonly #brokerWatchdog?: BrokerReconnectWatchdog;
  readonly #unsubscribeNotifications: () => void;
  #companionRunner?: BrokerCompanionSessionRunner;

  constructor(options: MbotDaemonServiceOptions) {
    this.#ownsStore = !options.store; this.#capabilityProbePaths = options.capabilityProbePaths; this.#pluginDiscoveryRoots = options.pluginDiscoveryRoots;
    this.store = options.store ?? new DaemonSqliteStore(options.dbPath ?? ':memory:');
    const stateDir = path.resolve(options.stateDir ?? path.join(options.workspaceRoot, '.mbot'));
    this.media = new MediaService({ db: this.store.db, stateDir });
    this.#settingsStore = new WorkbenchSettingsStore({ stateDir, workspaceRoot: options.workspaceRoot, defaultPermissionPolicy: options.permissionPolicy });
    this.engineService = new EngineService({ ...options.engineServiceOptions, brokerEnv: options.brokerEnv, stateDir, workspaceRoot: options.workspaceRoot });
    const { coordinator, enforceClaude } = this.#createCoordinator(options, stateDir);
    this.coordinator = coordinator;
    this.sessionPool = this.coordinator.sessionPool;
    this.sessionPool.registry.setMediaService(this.media);
    this.engineService.setOnAgyAccountLoggedOut((id) => this.sessionPool.retireAgyAccountSessions(id));
    this.workflowBlackboard = wireWorkflowBlackboardService({
      store: this.store, blackboardStore: this.sessionPool.blackboardStore,
      blackboardCoordinator: this.coordinator.blackboard, runtimeMcpHost: this.sessionPool.runtimeMcpHost,
      emitWorkflowUpdated: (event) => this.coordinator.emitStreamEvent({ conversationId: event.conversationId, payload: event }),
    });
    this.groupSettings = new GroupSettingsService({
      store: this.store, sessionPool: this.sessionPool, mediaService: this.media, reloadPartners: () => this.reloadPartners(),
      emitConversationUpserted: (c) => this.coordinator.emitStreamEvent({ conversationId: c.id, payload: { type: 'conversation_upserted', conversation: c } }),
    });
    if (options.idleReleaseNow) this.sessionPool.setIdleClock(options.idleReleaseNow);
    this.#seedOptionalBundled = resolveSeedOptionalBundled(options);
    this.sessionPool.registry.configureBundledSeeding({ bundledPartnersDir: options.bundledPartnersDir, seedOptionalBundled: this.#seedOptionalBundled });
    this.sessionPool.setPermissionPolicy(this.#settingsStore.getSettings().permissionPolicy);
    const durable = this.#initDurableQueueAndWake();
    this.pendingQueueStore = durable.pendingQueueStore; this.pendingQueueRecovery = durable.pendingQueueRecovery;
    this.managedHarnessStore = durable.managedHarnessStore; this.harnessCompletionWake = durable.harnessCompletionWake;
    this.managedHarnessManager = this.#initManagedHarnessManager(options, enforceClaude);
    this.dispatchQueueService = createDispatchSubsystem({ store: this.store, sessionPool: this.sessionPool, managedHarnessManager: this.managedHarnessManager, coordinator: this.coordinator }).dispatchQueueService;
    const aux = this.#createAuxiliaryServices(options, stateDir);
    this.#expertRuntime = aux.expertRuntime; this.#partnerCrud = aux.partnerCrud; this.#sourceSessionOpener = aux.sourceSessionOpener;
    this.#sideQuestion = aux.sideQuestion; this.scheduler = aux.scheduler; this.memoryCuration = aux.memoryCuration;
    this.bundledGroups = aux.bundledGroups; this.agyUsageRefresher = aux.agyUsageRefresher; this.notificationService = aux.notificationService;
    this.coordinator.setLifecycleCleanupHooks({
      closeCompanionSessions: (id) => this.#companionRunner?.closeConversationSessions(id) ?? Promise.resolve(),
      abortManagedHarnesses: (id) => this.managedHarnessManager.abortConversationHarnesses(id),
      cancelDispatchJobs: (id, reason) => this.dispatchQueueService.cancelConversationJobs(id, reason),
      abortBoundRoutines: (id) => this.scheduler.abortRoutinesForConversation(id),
      onPermanentDeleteConversation: (id) => this.memoryCuration.onConversationDeleted(id),
    });
    if (options.autoStartScheduler) this.scheduler.start(options.tickIntervalMs);
    if (options.autoStartScheduler || options.autoStartAgyUsageRefresher) this.agyUsageRefresher.start();
    this.#brokerWatchdog = this.#initBrokerWatchdog(options);
    this.idleReleaseWatcher = this.#initIdleReleaseWatcher(options); this.idleReleaseWatcher.start();
    this.#unsubscribeNotifications = this.coordinator.subscribeStream((env) => { this.notificationService.handleStreamEnvelope(env); });
    this.callbackService = createCallbackSubsystem({ store: this.store, settingsStore: this.#settingsStore, coordinator: this.coordinator, dispatchQueueService: this.dispatchQueueService, managedHarnessManager: this.managedHarnessManager, workflowBlackboard: this.workflowBlackboard, retryDelaysMs: options.callbackRetryDelaysMs, settleDebounceMs: options.callbackSettleDebounceMs });
  }

  #createCoordinator(options: MbotDaemonServiceOptions, stateDir: string): { coordinator: ConversationCoordinator; enforceClaude: boolean } {
    const companionDistiller = this.#initCompanionDistiller(options, stateDir);
    const enforceClaude = options.enforceClaudeAvailability ?? (!options.adapters && !options.daemon && !options.brokerClient);
    const coordinator = new ConversationCoordinator({
      store: this.store, keepDaemonAlive: options.keepDaemonAlive ?? true, workspaceRoot: options.workspaceRoot, mediaService: this.media,
      settingsStore: this.#settingsStore, defaultHarnessProvider: () => this.#settingsStore.getSettings().defaultHarness, defaultStartupModelProvider: () => this.#settingsStore.getSettings().defaultStartupModel,
      catalogModelsProvider: () => this.engineService.getCachedModelsCatalog().models, importSourceRoots: options.importSourceRoots,
      ...(companionDistiller ? { companionDistiller } : {}),
      poolConfig: {
        partnersRootDir: options.partnersRootDir, workspaceRoot: options.workspaceRoot, stateDir: options.stateDir, compiledRootDir: options.compiledRootDir,
        sharedSkillsRootDir: options.sharedSkillsRootDir, sharedMcpPool: options.sharedMcpPool, registerAgentsJson: options.registerAgentsJson, customAgentsJsonPath: options.customAgentsJsonPath,
        adapters: options.adapters, daemon: options.daemon, orchestration: options.orchestration, brokerMode: options.brokerMode, brokerClient: options.brokerClient, brokerCliPath: options.brokerCliPath,
        brokerEnv: options.brokerEnv, sessionLeasePolicy: options.sessionLeasePolicy, permissionPolicy: options.permissionPolicy,
        engineService: this.engineService, enforceClaudeAvailability: enforceClaude, defaultStartupModelProvider: () => this.#settingsStore.getSettings().defaultStartupModel,
      },
    });
    return { coordinator, enforceClaude };
  }

  #initDurableQueueAndWake(): { pendingQueueStore: PendingQueueStore; pendingQueueRecovery: PendingQueueRecovery; managedHarnessStore: ManagedHarnessStore; harnessCompletionWake: HarnessCompletionWake } {
    const pendingQueueStore = new PendingQueueStore(this.store.db);
    const pendingQueueRecovery = new PendingQueueRecovery({
      store: this.store, pendingStore: pendingQueueStore, sessionPool: this.sessionPool,
      subscribeStream: (l) => this.coordinator.subscribeStream(l),
      emitQueueUpdated: (c, t) => this.coordinator.historyService.emitQueueUpdated(c, t),
    });
    pendingQueueRecovery.bind();
    const managedHarnessStore = new ManagedHarnessStore(this.store.db);
    const harnessCompletionWake = new HarnessCompletionWake({
      store: this.store, managedStore: managedHarnessStore, sessionPool: this.sessionPool,
      emitQueueUpdated: (c, t) => this.coordinator.historyService.emitQueueUpdated(c, t),
    });
    return { pendingQueueStore, pendingQueueRecovery, managedHarnessStore, harnessCompletionWake };
  }

  #createAuxiliaryServices(options: MbotDaemonServiceOptions, stateDir: string) {
    const base = { store: this.store, sessionPool: this.sessionPool };
    const scheduler = new RoutineScheduler({ ...base, getSettings: () => this.getSettings(), workspaceRoot: options.workspaceRoot, emitStreamEvent: (input) => this.coordinator.emitStreamEvent(input), onTrashRoutineConversation: (id) => { void this.coordinator.teardownTrashedConversationRuntime(id); } });
    const memoryCuration = new MemoryCurationSeeder({ store: this.store, scheduler, stateDir, workspaceRoot: options.workspaceRoot, dbPath: options.dbPath, getPartnerGuideOnly: (id) => this.sessionPool.registry.getPartnerManifest(id)?.guideOnly === true });
    scheduler.setOnRoutineDeleted((id) => memoryCuration.markRoutineDeletedByUser(id));
    const bundledGroups = new BundledGroupSeeder({ store: this.store, stateDir, workspaceRoot: options.workspaceRoot, bundledGroupsDir: options.bundledGroupsDir, workflowStore: this.workflowBlackboard.workflowStore, scheduler, reloadPartners: () => this.reloadPartners(), listBundledPartners: () => this.listBundledPartners(), restoreBundledPartners: (i) => this.restoreBundledPartners(i), emitConversationUpserted: (c) => this.coordinator.emitStreamEvent({ conversationId: c.id, payload: { type: 'conversation_upserted', conversation: c } }), closeConversationSessions: (id) => this.sessionPool.closeConversationSessions(id) });
    const resolveControl = (id: string) => this.sessionPool.registry.isPartnerControlEnabled(id);
    const factory = createDaemonControlBridgeFactory({ facade: this, settingsStore: this.#settingsStore, smartRouteStore: this.sessionPool.smartRouteStore, resolveControlEnabled: resolveControl });
    this.sessionPool.runtimeMcpHost.setControlBridgeFactory(factory, resolveControl);
    return {
      expertRuntime: new ExpertRuntimeService({ ...base, blackboard: this.coordinator.blackboard, managedHarnessStore: this.managedHarnessStore }),
      partnerCrud: new PartnerCrudService({ ...base, settingsStore: this.#settingsStore, mediaService: this.media, emitStreamEvent: (i) => this.coordinator.emitStreamEvent(i) }),
      sourceSessionOpener: new SourceSessionOpenerService({ ...base, epochStore: this.coordinator.blackboard.epochStore, emitConversationUpserted: (c) => this.coordinator.emitStreamEvent({ conversationId: c.id, payload: { type: 'conversation_upserted', conversation: c } }), defaultHarnessProvider: () => this.#settingsStore.getSettings().defaultHarness, importSourceRoots: options.importSourceRoots }),
      scheduler, memoryCuration, bundledGroups,
      agyUsageRefresher: createAgyUsageRefresherForEngine(this.engineService, { disabled: options.autoStartAgyUsageRefresher === false }),
      notificationService: new NotificationService({ store: this.store, emitStreamEvent: (e) => this.coordinator.emitStreamEvent(e) }),
      sideQuestion: new SideQuestionService({
        store: this.store, blackboardStore: this.sessionPool.blackboardStore, affairsStore: this.workflowBlackboard.affairsStore,
        stateDir: this.sessionPool.stateDir, workspaceRoot: options.workspaceRoot,
        engineService: this.engineService, getSettings: () => this.#settingsStore.getSettings(),
        getSmartRoutes: () => this.sessionPool.smartRouteStore.listRoutes(),
        getCachedCatalog: () => this.engineService.getCachedModelsCatalog(),
        executeZeroToolPrompt: options.sideQuestionExecutor,
        openSession: async (req) => {
          if (this.sessionPool.isBrokerBacked) return (await this.sessionPool.ensureBrokerClient()).openSession(req);
          const adapter = options.adapters?.[req.artifact.harness] ?? Object.values(options.adapters ?? {})[0];
          if (!adapter) throw new Error(`No harness adapter available for side question (${req.artifact.harness}).`);
          return adapter.openSession(req);
        },
      }),
    };
  }

  #initCompanionDistiller(options: MbotDaemonServiceOptions, stateDir: string): CompanionDistillerService | undefined {
    const brokerBacked = Boolean(options.brokerClient) || (options.brokerMode ?? (options.adapters || options.daemon ? 'in-process' : 'auto')) === 'auto';
    if (!brokerBacked) return undefined;
    const sessionStore = new CompanionSessionStore(this.store.db);
    this.#companionRunner = new BrokerCompanionSessionRunner({
      getBrokerClient: () => this.sessionPool.ensureBrokerClient(), workspaceRoot: options.workspaceRoot, stateDir, engineService: this.engineService,
      getSettings: () => this.#settingsStore.getSettings(), getSmartRoutes: () => this.sessionPool.smartRouteStore.listRoutes(),
      getCachedCatalog: () => this.engineService.getCachedModelsCatalog(), sessionStore,
      getConversationTitle: (id) => this.store.getConversation(id)?.title, ...(options.idleReleaseNow ? { now: options.idleReleaseNow } : {}),
    });
    return new CompanionDistillerService({ runner: this.#companionRunner, sessionStore });
  }

  #initManagedHarnessManager(options: MbotDaemonServiceOptions, enforceClaudeAvailability: boolean): ManagedHarnessManager {
    const managerOptions: ManagedHarnessManagerOptions = {
      managedStore: this.managedHarnessStore, sqliteStore: this.store, workspaceRoot: options.workspaceRoot,
      partnersRootDir: options.partnersRootDir, bundledPartnersDir: options.bundledPartnersDir, stateDir: this.sessionPool.stateDir,
      getBrokerClient: () => this.sessionPool.ensureBrokerClient(), emitStreamEvent: (i) => this.coordinator.emitStreamEvent(i),
      engineService: this.engineService, enforceClaudeAvailability, getSettings: () => this.#settingsStore.getSettings(),
      getSmartRoutes: () => this.sessionPool.smartRouteStore.listRoutes(), getCachedCatalog: () => this.engineService.getCachedModelsCatalog(),
      getPartnerPassiveModels: (partnerId) => this.sessionPool.registry.getPartnerManifest(partnerId)?.passiveModels,
      runtimeMcpHost: this.sessionPool.runtimeMcpHost,
      onRunSettled: (run, touchedFiles) => {
        if (run.parentConversationId && touchedFiles.length > 0) this.coordinator.blackboard.recordManagedHarnessFootprint(run.parentConversationId, touchedFiles, run.parentThreadId);
        recordWorkerReceiptFromRun({ run, touchedFiles, affairsStore: this.workflowBlackboard.affairsStore });
        this.dispatchQueueService.handleManagedRunSettled(run, touchedFiles);
        this.callbackService.onManagedRunSettled(run, this.harnessCompletionWake.handleRunSettled(run, touchedFiles));
      },
    };
    const manager = new ManagedHarnessManager(managerOptions);
    this.sessionPool.setManagedPermissionResponder((id, payload) => manager.respondManagedPermission(id, payload));
    this.coordinator.blackboard.setManagedRunsProvider((cid) => manager.listManagedHarnesses(cid));
    this.sessionPool.runtimeMcpHost.setHarnessBridgeFactory((ctx) => manager.createToolBridge({ conversationId: ctx.conversationId, threadId: ctx.threadId ?? null, partnerId: ctx.partnerId, cwd: ctx.workspaceRoot }));
    return manager;
  }

  #initBrokerWatchdog(options: MbotDaemonServiceOptions): BrokerReconnectWatchdog | undefined {
    if (!this.sessionPool.isBrokerBacked) return undefined;
    return createBrokerReconnectWatchdog({
      getClient: () => this.sessionPool.brokerClient,
      connect: () => connectBrokerClient({ stateDir: this.sessionPool.stateDir, brokerCliPath: options.brokerCliPath, brokerEnv: options.brokerEnv }),
      reconcile: () => this.callbackService.duringRecovery(() => this.#reconcileBrokerState()),
    });
  }

  async #reconcileBrokerState(): Promise<number> {
    const sessions = await this.sessionPool.reconcileBrokerSessions();
    await this.pendingQueueRecovery.recoverPendingQueues();
    await this.coordinator.recoverPendingGroupWakes();
    const harnesses = this.sessionPool.isBrokerBacked ? await this.managedHarnessManager.reconcileRunningHarnesses() : 0;
    this.dispatchQueueService.reconcileStaleJobs();
    await this.harnessCompletionWake.sweepPendingNotifications();
    return sessions + harnesses;
  }

  #initIdleReleaseWatcher(options: MbotDaemonServiceOptions): IdleReleaseWatcher {
    return new IdleReleaseWatcher({
      getSettings: () => this.#settingsStore.getSettings(),
      listPrimaryCandidates: (nowMs) => this.sessionPool.listIdleReleaseCandidates(nowMs),
      closePrimarySession: (scopeKey, gen) => this.sessionPool.closeIdleScopeSession(scopeKey, gen),
      listLivePrimaryDaemonIds: () => this.sessionPool.listLiveDaemonSessionIds(),
      listCompanionCandidates: (nowMs) => this.#companionRunner?.listIdleCandidates(nowMs) ?? [],
      closeCompanionSession: (convId, lastAt) => this.#companionRunner?.closeIdleSession(convId, lastAt) ?? Promise.resolve(false),
      listLiveCompanionDaemonIds: () => this.#companionRunner?.listLiveDaemonSessionIds() ?? [],
      getQueuedMessageCount: (scopeKey) => this.sessionPool.orchestration.getQueueStatus(scopeKey).items.length,
      listPendingPermissions: (convId) => this.store.listPendingPermissionTickets(convId),
      listManagedHarnesses: (convId) => this.managedHarnessManager.listManagedHarnesses(convId),
      listRunningManagedHarnesses: (convId) => this.managedHarnessManager.listRunningManagedHarnesses(convId),
      listRoutines: () => this.scheduler.listRoutines(),
      getConversation: (convId) => this.store.getConversation(convId),
      getBrokerClientIfConnected: () => this.sessionPool.brokerClient,
      hasKnownScopeDaemonSession: (id) => Boolean(this.store.getPartnerScopeSessionByDaemonId(id)),
      scanIntervalMs: options.idleReleaseScanIntervalMs,
      now: options.idleReleaseNow,
    });
  }

  startScheduler(tickIntervalMs?: number): void { this.scheduler.start(tickIntervalMs); this.agyUsageRefresher.start(); }
  stopScheduler(): void { this.scheduler.stop(); this.agyUsageRefresher.stop(); }
  getHealth(): DaemonHealthSnapshot { return buildDaemonHealthWithRuntime(this.coordinator.getHealth(), { sessionPool: this.sessionPool, managedHarnessManager: this.managedHarnessManager, companionRunner: this.#companionRunner, db: this.store.db, stateDir: this.sessionPool.stateDir }); }
  restartBroker(options?: { force?: boolean }): Promise<RestartBrokerResult> { return restartRuntimeBroker({ sessionPool: this.sessionPool, managedHarnessManager: this.managedHarnessManager, companionRunner: this.#companionRunner }, options); }
  getSettings(): WorkbenchSettings { return this.#settingsStore.getSettings(); }
  updateSettings(input: UpdateWorkbenchSettingsInput): WorkbenchSettings {
    const next = this.#settingsStore.updateSettings(input);
    this.sessionPool.setPermissionPolicy(next.permissionPolicy);
    return next;
  }
  getEnginesStatus(options?: { refresh?: boolean }): Promise<EnginesStatusSnapshot> { return this.engineService.getEnginesStatus(options); }
  updateEnginePaths(input: UpdateEnginePathsInput): Promise<EnginesStatusSnapshot> { return this.engineService.updateEnginePaths(input); }
  importAntigravityToken(input: ImportAntigravityTokenInput): Promise<ImportAntigravityTokenResult> { return this.engineService.importAntigravityToken(input); }
  resetAntigravityAuth(): Promise<EnginesStatusSnapshot & { readonly status: EngineRuntimeStatus }> { return this.engineService.resetAntigravityAuth(); }
  listLocalClaudeProviders(): Promise<LocalClaudeProviderSummary[]> { return this.engineService.listLocalClaudeProviders(); }
  importClaudeConfig(input: ImportClaudeConfigInput): Promise<ImportClaudeConfigResult> { return this.engineService.importClaudeConfig(input); }
  getModelsCatalog(options?: { refresh?: boolean }): Promise<ModelsCatalogResponse> { return this.engineService.getModelsCatalog(options); }
  listPartners(): RegisteredPartnerRecord[] { return this.coordinator.listPartners(); }
  reloadPartners(): Promise<RegisteredPartnerRecord[]> { return this.coordinator.reloadPartners(); }
  setPartnerDefaultHarness(partnerId: string, harness: HarnessId): Promise<RegisteredPartnerRecord> { return this.coordinator.setPartnerDefaultHarness(partnerId, harness); }

  get capabilityRegistry(): CapabilityRegistryService { return this.sessionPool.capabilityRegistry; }
  get blackboardStore(): GroupBlackboardStore { return this.sessionPool.blackboardStore; }
  getPartnerDetail(partnerId: string): Promise<PartnerDetailWithGrantsRecord> { return this.#partnerCrud.getPartnerDetail(partnerId); }
  async createPartner(input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord> { const p = await this.#partnerCrud.createPartner(input); this.memoryCuration.ensurePartnerRoutine(p.id, p.manifest.guideOnly); return p; }
  updatePartner(partnerId: string, input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord> { return this.#partnerCrud.updatePartner(partnerId, input); }
  async deletePartner(partnerId: string): Promise<DeletePartnerResult> { const res = await this.#partnerCrud.deletePartner(partnerId); if (res.deleted) this.memoryCuration.onPartnerDeleted(res.partnerId); return res; }
  listBundledPartners(): Promise<ListBundledPartnersResult> { return this.#partnerCrud.listBundledPartners(); }
  restoreBundledPartners(input?: RestoreBundledPartnersInput): Promise<RestoreBundledPartnersResult> { return this.#partnerCrud.restoreBundledPartners(input); }
  seedBundledGroups(): Promise<void> { return this.#seedOptionalBundled ? this.bundledGroups.seedMissingBundledGroups() : Promise.resolve(); }
  seedMemoryCurationRoutines() { return this.memoryCuration.seedMissingRoutines(); }
  listBundledGroups(): Promise<ListBundledGroupsResult> { return this.bundledGroups.listBundledGroups(); }
  restoreBundledGroups(input?: RestoreBundledGroupsInput): Promise<RestoreBundledGroupsResult> { return this.bundledGroups.restoreBundledGroups(input); }

  listCapabilities(): CapabilitiesSnapshot { return { skills: this.sessionPool.capabilityRegistry.listSkills('global'), botSkills: this.sessionPool.capabilityRegistry.listSkills('bot'), mcpServers: this.sessionPool.capabilityRegistry.listMcpServers() }; }
  getCapabilitySkill(id: string, options?: { pool?: SkillPoolKind }): SelfOwnedSkillDetail | undefined { return this.sessionPool.capabilityRegistry.getSkill(id, options); }
  upsertCapabilitySkill(input: UpsertCapabilitySkillInput): SelfOwnedSkillSummary { return upsertCapabilitySkillEntry(this.sessionPool, input); }
  deleteCapabilitySkill(id: string, options?: { pool?: SkillPoolKind }): boolean { return this.sessionPool.capabilityRegistry.deleteSkill(id, options); }
  upsertCapabilityMcp(input: UpsertCapabilityMcpInput): SelfOwnedMcpServerEntry { return this.sessionPool.capabilityRegistry.upsertMcpServer(input.id, input.spec, { enabled: input.enabled, description: input.description, source: input.source }); }
  deleteCapabilityMcp(id: string): boolean { return this.sessionPool.capabilityRegistry.deleteMcpServer(id); }
  scanLocalCapabilities(): LocalCapabilityCandidate[] { return scanLocalCapabilitiesFn(this.sessionPool.capabilityRegistry, this.#capabilityProbePaths); }
  importLocalCapabilities(input?: ImportCapabilitiesInput): ImportCapabilitiesResult { return importLocalCapabilitiesEntry(this.sessionPool, input, this.#capabilityProbePaths); }
  listDiscoveredSkills(query?: { cwd?: string; partnerId?: string }): Promise<DiscoveredSkillSummary[]> { return listDiscoveredSkillEntries(this.sessionPool, query); }
  importDiscoveredSkill(input: { id: string; sourceDir: string; cwd?: string; partnerId?: string; pool?: SkillPoolKind }): Promise<SelfOwnedSkillSummary> { return importDiscoveredSkillEntry(this.sessionPool, input); }
  listDiscoveredPlugins(): DiscoveredPluginsSnapshot { return listDiscoveredPluginsFn(this.sessionPool.capabilityRegistry, this.#pluginDiscoveryRoots); }
  importDiscoveredPlugin(input: ImportPluginInput): Promise<ImportPluginResult> { return importDiscoveredPluginFn(this.sessionPool, input, this.#pluginDiscoveryRoots); }
  checkSkillUpdates(options?: { force?: boolean }): SkillUpdatesSnapshot { return checkImportedSkillUpdates(this.sessionPool.capabilityRegistry, options); }
  syncSkillUpdate(skillId: string): SkillSyncUpdateResult { return syncImportedSkillUpdate(this.sessionPool.capabilityRegistry, skillId); }

  getConversationBlackboard(conversationId: string): ConversationBlackboardSnapshot { return this.coordinator.blackboard.getConversationBlackboard(conversationId); }
  getConversationCompanionSnapshot(conversationId: string): ConversationCompanionSnapshot { return this.coordinator.blackboard.getConversationCompanionSnapshot(conversationId); }
  getConversationExpertRuntime(conversationId: string): ConversationExpertRuntimeSnapshot { return this.#expertRuntime.getConversationExpertRuntime(conversationId); }
  getConversationDispatchJobs(conversationId: string): DispatchJobsSnapshot { return this.dispatchQueueService.getSnapshot(conversationId); }
  pageBlackboardEntries(input: { conversationId: string; beforeSeq?: number; limit?: number; includeArchived?: boolean }): BlackboardPageResult { return this.coordinator.blackboard.pageBlackboardEntries(input); }
  createBlackboardDigest(input: CreateBlackboardDigestInput): BlackboardDigestRecord[] { return this.coordinator.blackboard.createBlackboardDigest(input); }
  patchBlackboardDigest(input: PatchBlackboardDigestInput): BlackboardDigestRecord[] { return this.coordinator.blackboard.patchBlackboardDigest(input); }
  compactConversationBlackboard(conversationId: string, options?: { force?: boolean }): Promise<CompactAndLearnResult> { return this.coordinator.blackboard.compactConversationBlackboard(conversationId, options); }
  askSideQuestion(conversationId: string, input: SideQuestionInput): Promise<SideQuestionResult> { return this.#sideQuestion.ask(conversationId, input); }
  askSideQuestionStream(conversationId: string, input: SideQuestionInput, callbacks?: SideQuestionStreamCallbacks): Promise<SideQuestionResult> { return this.#sideQuestion.askStream(conversationId, input, callbacks); }
  setConversationDistillMode(conversationId: string, input: SetDistillModeInput): Promise<SetDistillModeResult> { return this.coordinator.setConversationDistillMode(conversationId, input); }

  listConversations(): ConversationRecord[] { return this.coordinator.listConversations(); }
  getConversation(conversationId: string): ConversationRecord | undefined { return this.coordinator.getConversation(conversationId); }
  async createConversation(input: CreateConversationInput): Promise<ConversationRecord> { const c = await this.coordinator.createConversation(input); this.memoryCuration.ensureGroupRoutine(c); return c; }
  updateConversation(conversationId: string, input: UpdateConversationInput): Promise<ConversationRecord> { return this.coordinator.updateConversation(conversationId, input); }
  deleteConversation(conversationId: string, options?: { permanent?: boolean }): Promise<DeleteConversationResult> { return this.coordinator.deleteConversation(conversationId, options); }
  emptyConversationTrash(): Promise<EmptyTrashResult> { return this.coordinator.emptyConversationTrash(); }
  updateConversationRuntimeConfig(conversationId: string, patch: UpdateConversationRuntimeConfigInput): Promise<ConversationRecord> { return this.coordinator.updateConversationRuntimeConfig(conversationId, patch); }
  updateThreadRuntimeConfig(id: string, threadId: string, patch: UpdateConversationRuntimeConfigInput) { return this.coordinator.updateThreadRuntimeConfig(id, threadId, patch); }
  listThreads(conversationId: string): TopicThreadRecord[] { return this.coordinator.listThreads(conversationId); }
  createThread(input: CreateThreadInput): TopicThreadRecord { return this.coordinator.createThread(input); }
  listMessages(input: ListMessagesInput): ChatMessageRecord[] { return this.coordinator.listMessages(input); }
  async postMessage(input: PostConversationMessageInput): Promise<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[]; callbackRegistration?: CallbackRegistrationResult }> {
    const res = await this.coordinator.postMessage(input);
    const reg = this.callbackService.registerConversationCallbackOnPost({ conversationId: input.conversationId, threadId: input.threadId ?? null, userMessageId: res.userMessage.id, content: res.userMessage.content, origin: input.callerKind ?? 'human', callback: input.callback, dispatches: res.dispatches });
    return reg ? { ...res, callbackRegistration: reg } : res;
  }
  listConversationQueue(conversationId: string, threadId?: string | null): ConversationQueueItem[] { return this.coordinator.historyService.listConversationQueue(conversationId, threadId); }
  updateConversationQueueItem(conversationId: string, messageId: string, input: UpdateConversationQueueItemInput): { item: ConversationQueueItem; items: ConversationQueueItem[] } { return this.coordinator.historyService.updateConversationQueueItem(conversationId, messageId, input); }
  cancelConversationQueueItem(conversationId: string, messageId: string, input: QueueItemTargetInput): { cancelled: boolean; items: ConversationQueueItem[] } { return this.coordinator.historyService.cancelConversationQueueItem(conversationId, messageId, input); }
  promoteConversationQueueItem(conversationId: string, messageId: string, input: QueueItemTargetInput): Promise<{ outcome: QueuePromoteOutcome; items: ConversationQueueItem[] }> { return this.coordinator.historyService.promoteConversationQueueItem(conversationId, messageId, input); }
  moveConversationQueueItem(conversationId: string, messageId: string, input: MoveConversationQueueItemInput): { items: ConversationQueueItem[] } { return this.coordinator.historyService.moveConversationQueueItem(conversationId, messageId, input); }
  acquireQueueEditLease(conversationId: string, messageId: string, input: QueueItemTargetInput & { readonly ttlMs?: number }) { return this.coordinator.historyService.acquireQueueEditLease(conversationId, messageId, input); }
  releaseQueueEditLease(conversationId: string, messageId: string, input: QueueItemTargetInput) { return this.coordinator.historyService.releaseQueueEditLease(conversationId, messageId, input); }
  previewConversationRewind(conversationId: string, input: RewindPreviewInput): Promise<RewindPreviewResult> { return this.coordinator.historyService.previewConversationRewind(conversationId, input); }
  commitConversationRewind(conversationId: string, input: RewindCommitInput): Promise<RewindCommitResult> { return this.coordinator.historyService.commitConversationRewind(conversationId, input); }
  forkConversation(conversationId: string, input: ForkConversationInput): Promise<{ conversation: ConversationRecord; forkStrategy?: 'native-turn' | 'native-latest' | 'epoch-handoff' }> { return this.coordinator.historyService.forkConversation(conversationId, input); }
  listGroupWakes(conversationId: string, threadId?: string | null): GroupWakeRecord[] { return this.coordinator.groupWakeService.listGroupWakes(conversationId, threadId); }
  cancelGroupWake(conversationId: string, partnerId: string, threadId?: string | null): { cancelled: boolean; wakes: GroupWakeRecord[] } { return this.coordinator.groupWakeService.cancelGroupWake(conversationId, partnerId, threadId); }
  steerGroupWake(conversationId: string, partnerId: string, threadId?: string | null): Promise<GroupWakeSteerResult> { return this.coordinator.groupWakeService.steerGroupWake(conversationId, partnerId, threadId); }
  steerSession(daemonSessionId: string, text: string, attachments?: readonly ImageAttachment[]): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> { return this.coordinator.steerSession(daemonSessionId, text, attachments); }
  abortSession(daemonSessionId: string): Promise<void> { return this.coordinator.abortSession(daemonSessionId); }
  listPendingPermissions(conversationId?: string): PermissionTicketRecord[] { return this.coordinator.listPendingPermissions(conversationId); }
  listActiveTurns(conversationId?: string) { return this.coordinator.listActiveTurns(conversationId); }
  respondPermission(requestId: string, input: { optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string }): Promise<PermissionTicketRecord> { return this.coordinator.respondPermission(requestId, input); }
  openSourceSession(input: OpenSourceSessionInput, trajectoryReader?: SourceSessionTrajectoryReader): Promise<OpenSourceSessionResult> { return this.#sourceSessionOpener.openSourceSession(input, trajectoryReader); }
  createTaskHandoff(input: CreateTaskHandoffInput): Promise<TaskHandoffRecord> { return this.coordinator.createTaskHandoff(input); }
  listTaskHandoffs(conversationId: string): TaskHandoffRecord[] { return this.coordinator.listTaskHandoffs(conversationId); }
  listRoutines(): RoutineRecord[] { return this.scheduler.listRoutines(); }
  createRoutine(input: CreateRoutineInput): RoutineRecord { return this.scheduler.createRoutine(input); }
  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord { return this.scheduler.updateRoutine(routineId, patch); }
  deleteRoutine(routineId: string): boolean { return this.scheduler.deleteRoutine(routineId); }
  triggerRoutineNow(routineId: string): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> { return this.scheduler.triggerRoutineNow(routineId); }
  async spawnManagedHarness(input: SpawnManagedHarnessInput): Promise<ManagedHarnessRunRecord> {
    const run = await this.managedHarnessManager.spawnManagedHarness(input);
    this.callbackService.registerManagedHarnessCallback(run, input.callback);
    return run;
  }
  listManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[] { return this.managedHarnessManager.listManagedHarnesses(conversationId); }
  listRunningManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[] { return this.managedHarnessManager.listRunningManagedHarnesses(conversationId); }
  getManagedHarness(runId: string): ManagedHarnessRunRecord | undefined { return this.managedHarnessManager.getManagedHarness(runId); }
  steerManagedHarness(runId: string, text: string, options?: SteerManagedHarnessOptions): Promise<SteerManagedHarnessResult> { return this.managedHarnessManager.steerManagedHarness(runId, text, options); }
  continueManagedHarness(runId: string, text: string, options?: ContinueManagedHarnessOptions): Promise<ContinueManagedHarnessResult> { return this.managedHarnessManager.continueManagedHarness(runId, text, options); }
  abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord> { return this.managedHarnessManager.abortManagedHarness(runId); }
  waitManagedHarnesses(runIds: readonly string[], timeoutMs?: number): Promise<ManagedHarnessRunRecord[]> { return this.managedHarnessManager.waitManagedHarnesses(runIds, timeoutMs); }
  get isBrokerBacked(): boolean { return this.sessionPool.isBrokerBacked; }
  handleRuntimeMcpHttpRequest(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> { return this.sessionPool.runtimeMcpHost.handleExternalHttpRequest(req, res, token); }
  async reconcileBrokerSessions(): Promise<number> { const count = await this.callbackService.duringRecovery(() => this.#reconcileBrokerState()); this.#brokerWatchdog?.start(); return count; }
  scanImports(): ImportCandidateSummary[] { return this.coordinator.scanImports(); }
  executeImport(input: ExecuteImportInput): Promise<ExecuteImportResult> { return this.coordinator.executeImport(input); }
  subscribeStream(listener: (envelope: DaemonStreamEnvelope) => void, options?: { afterSeq?: number; conversationId?: string }): () => void { return this.coordinator.subscribeStream(listener, options); }
  publishNotification(input: PublishNotificationInput): PublishNotificationResult { return this.notificationService.publish(input); }
  listCallbackDeliveries(limit?: number): CallbackDeliveryRecord[] { return this.callbackService.listDeliveries(limit); }
  probeCastorCallback(input?: { mcpUrl?: string }): Promise<CastorProbeResult> { return this.callbackService.probeCastor(input); }
  testCallback(input: TestCallbackRequest): Promise<CallbackDeliveryRecord> { return this.callbackService.testCallback(input); }
  retryCallbackDelivery(deliveryId: string): Promise<CallbackDeliveryRecord> { return this.callbackService.retryDelivery(deliveryId); }
  getCallbackRegistrationByRunId(runId: string): CallbackRegistrationResult | undefined { return this.callbackService.getCallbackRegistrationByRunId(runId); }
  async close(options?: DaemonStopOptions): Promise<void> {
    this.#unsubscribeNotifications(); await this.callbackService.close();
    this.idleReleaseWatcher.stop(); this.#brokerWatchdog?.stop(); this.scheduler.stop(); this.agyUsageRefresher.stop();
    this.pendingQueueRecovery.dispose(); await this.#companionRunner?.closeAll(options);
    await this.managedHarnessManager.closeAll(options); await this.harnessCompletionWake.close();
    await this.coordinator.close(options); if (this.#ownsStore) this.store.close();
  }
}
