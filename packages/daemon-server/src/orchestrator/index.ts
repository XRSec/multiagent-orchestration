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
import { importLocalCapabilities as importLocalCapabilitiesFn, scanLocalCapabilities as scanLocalCapabilitiesFn, type CapabilityRegistryService } from '../capabilities/index.ts';
import { BrokerCompanionSessionRunner, CompanionDistillerService, CompanionSessionStore, type GroupBlackboardStore } from '../blackboard/index.ts';
import { SideQuestionService, type SideQuestionPromptExecutor } from '../blackboard/side-question-service.ts';
import type {
  BlackboardDigestRecord, BlackboardPageResult, CapabilitiesSnapshot, CapabilityProbePaths,
  ChatMessageRecord, CompactAndLearnResult, ConversationBlackboardSnapshot, ConversationCompanionSnapshot,
  ConversationExpertRuntimeSnapshot, ConversationQueueItem, ConversationRecord, CreateBlackboardDigestInput,
  CreateConversationInput, CreateRoutineInput, CreateTaskHandoffInput, CreateThreadInput, DaemonHealthSnapshot,
  DaemonServiceFacade, DaemonStopOptions, DaemonStreamEnvelope, DeleteConversationResult, DeletePartnerResult,
  EmptyTrashResult, EngineRuntimeStatus, EnginesStatusSnapshot, ExecuteImportInput, ExecuteImportResult,
  ForkConversationInput, ImportAntigravityTokenInput, ImportAntigravityTokenResult, ImportCapabilitiesInput,
  ImportCapabilitiesResult, ImportClaudeConfigInput, ImportClaudeConfigResult, ListBundledPartnersResult,
  LocalCapabilityCandidate, LocalClaudeProviderSummary, ManagedHarnessRunRecord, MessageDispatchResult,
  ModelsCatalogResponse, MoveConversationQueueItemInput, PartnerDetailWithGrantsRecord, PatchBlackboardDigestInput,
  PermissionTicketRecord, PostConversationMessageInput, QueueItemTargetInput, QueuePromoteOutcome,
  RegisteredPartnerRecord, RestoreBundledPartnersInput, RestoreBundledPartnersResult, RewindCommitInput,
  RewindCommitResult, RewindPreviewInput, RewindPreviewResult, RoutineRecord, SelfOwnedMcpServerEntry,
  SelfOwnedSkillDetail, SelfOwnedSkillSummary, SetDistillModeInput, SetDistillModeResult, SideQuestionInput,
  SideQuestionResult, SpawnManagedHarnessInput,
  SteerManagedHarnessResult, TaskHandoffRecord, TopicThreadRecord, UpdateConversationInput,
  UpdateConversationQueueItemInput, UpdateConversationRuntimeConfigInput, UpdateEnginePathsInput,
  UpdateRoutineInput, UpdateWorkbenchSettingsInput, UpsertCapabilityMcpInput, UpsertCapabilitySkillInput,
  UpsertPartnerWithGrantsInput, WorkbenchSettings,
} from '../contracts.ts';
import { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import { PendingQueueStore } from '../db/pending-queue-store.ts';
import { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { EngineService, type EngineServiceOptions } from '../engines/index.ts';
import type { ImportCandidateSummary, ImportSourceRoots } from '../imports/types.ts';
import { RoutineScheduler } from '../scheduler/routine-scheduler.ts';
import { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import { connectBrokerClient, createBrokerReconnectWatchdog, type BrokerReconnectWatchdog } from './broker-reconciler.ts';
import { ConversationCoordinator, extractPartnerMentions, type ConversationCoordinatorOptions } from './conversation-coordinator.ts';
import { ExpertRuntimeService } from './expert-runtime-service.ts';
import { HarnessCompletionWake, type HarnessCompletionWakeOptions } from './harness-completion-wake.ts';
import { IdleReleaseWatcher, type IdleReleaseSweepSummary } from './idle-release-watcher.ts';
import { ManagedHarnessManager, type ManagedHarnessManagerOptions } from './managed-harness-manager.ts';
import { PartnerCrudService, type PartnerCrudServiceOptions } from './partner-crud-service.ts';
import { PendingQueueRecovery, type PendingQueueRecoveryOptions } from './pending-queue-recovery.ts';
import { PartnerSessionPool, type PartnerSessionPoolOptions, type PooledScopeSession, type TurnCompletionResult } from './session-pool.ts';

export { BlackboardCoordinator, type BlackboardCoordinatorOptions } from './blackboard-coordinator.ts';
export { RuntimeMcpHost, createBlackboardReader, deriveRuntimeSessionToken, type RuntimeMcpHostOptions } from './runtime-mcp-host.ts';
export { ConversationCoordinator, extractPartnerMentions, type ConversationCoordinatorOptions } from './conversation-coordinator.ts';
export { ConversationHistoryService, type ConversationHistoryServiceOptions } from './conversation-history-service.ts';
export { WorkspaceSnapshotService } from './workspace-snapshot-service.ts';
export { ExpertRuntimeService, type ExpertRuntimeServiceOptions } from './expert-runtime-service.ts';
export { HarnessCompletionWake, type HarnessCompletionWakeOptions } from './harness-completion-wake.ts';
export { ManagedHarnessManager, type ManagedHarnessManagerOptions } from './managed-harness-manager.ts';
export { BundledPartnerSeeder, type BundledPartnerSeederOptions } from './bundled-partner-seeder.ts';
export { PartnerCrudService, type PartnerCrudServiceOptions } from './partner-crud-service.ts';
export { PendingQueueRecovery, type PendingQueueRecoveryOptions } from './pending-queue-recovery.ts';
export { IdleReleaseWatcher, type IdleReleaseSweepSummary } from './idle-release-watcher.ts';
export { PartnerSessionPool, type DispatchScopeInput, type PartnerSessionPoolOptions, type PooledScopeSession, type TurnCompletionResult } from './session-pool.ts';

export interface MbotDaemonServiceOptions {
  dbPath?: string;
  store?: DaemonSqliteStore;
  partnersRootDir: string;
  workspaceRoot: string;
  stateDir?: string;
  bundledPartnersDir?: string;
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
  sessionLeasePolicy?: Partial<SessionLeasePolicy>;
  permissionPolicy?: PermissionPolicy;
  keepDaemonAlive?: boolean;
  autoStartScheduler?: boolean;
  tickIntervalMs?: number;
  idleReleaseScanIntervalMs?: number;
  idleReleaseNow?: () => number;
  sideQuestionExecutor?: SideQuestionPromptExecutor;
}

function buildPoolConfig(
  options: MbotDaemonServiceOptions,
): Omit<PartnerSessionPoolOptions, 'store' | 'emitStreamEvent' | 'appendChatMessage'> {
  return {
    partnersRootDir: options.partnersRootDir,
    workspaceRoot: options.workspaceRoot,
    stateDir: options.stateDir,
    compiledRootDir: options.compiledRootDir,
    sharedSkillsRootDir: options.sharedSkillsRootDir,
    sharedMcpPool: options.sharedMcpPool,
    registerAgentsJson: options.registerAgentsJson,
    customAgentsJsonPath: options.customAgentsJsonPath,
    adapters: options.adapters,
    daemon: options.daemon,
    orchestration: options.orchestration,
    brokerMode: options.brokerMode,
    brokerClient: options.brokerClient,
    brokerCliPath: options.brokerCliPath,
    brokerEnv: options.brokerEnv,
    sessionLeasePolicy: options.sessionLeasePolicy,
    permissionPolicy: options.permissionPolicy,
  };
}

export class MbotDaemonService implements DaemonServiceFacade {
  readonly store: DaemonSqliteStore;
  readonly coordinator: ConversationCoordinator;
  readonly sessionPool: PartnerSessionPool;
  readonly scheduler: RoutineScheduler;
  readonly engineService: EngineService;
  readonly managedHarnessStore: ManagedHarnessStore;
  readonly managedHarnessManager: ManagedHarnessManager;
  readonly pendingQueueStore: PendingQueueStore;
  readonly pendingQueueRecovery: PendingQueueRecovery;
  readonly harnessCompletionWake: HarnessCompletionWake;
  readonly idleReleaseWatcher: IdleReleaseWatcher;
  readonly #expertRuntime: ExpertRuntimeService;
  readonly #settingsStore: WorkbenchSettingsStore;
  readonly #partnerCrud: PartnerCrudService;
  readonly #sideQuestion: SideQuestionService;
  readonly #capabilityProbePaths?: CapabilityProbePaths;
  readonly #ownsStore: boolean;
  readonly #brokerWatchdog?: BrokerReconnectWatchdog;
  #companionRunner?: BrokerCompanionSessionRunner;

  constructor(options: MbotDaemonServiceOptions) {
    this.#ownsStore = !options.store;
    this.#capabilityProbePaths = options.capabilityProbePaths;
    this.store = options.store ?? new DaemonSqliteStore(options.dbPath ?? ':memory:');
    const stateDir = path.resolve(options.stateDir ?? path.join(options.workspaceRoot, '.mbot'));
    this.#settingsStore = new WorkbenchSettingsStore({
      stateDir,
      workspaceRoot: options.workspaceRoot,
      defaultPermissionPolicy: options.permissionPolicy,
    });
    this.engineService = new EngineService({
      ...options.engineServiceOptions,
      brokerEnv: options.brokerEnv,
      stateDir,
      workspaceRoot: options.workspaceRoot,
    });
    const companionDistiller = this.#initCompanionDistiller(options);
    this.coordinator = new ConversationCoordinator({
      store: this.store,
      keepDaemonAlive: options.keepDaemonAlive ?? true,
      workspaceRoot: options.workspaceRoot,
      settingsStore: this.#settingsStore,
      defaultHarnessProvider: () => this.#settingsStore.getSettings().defaultHarness,
      catalogModelsProvider: () => this.engineService.getCachedModelsCatalog().models,
      importSourceRoots: options.importSourceRoots,
      ...(companionDistiller ? { companionDistiller } : {}),
      poolConfig: { ...buildPoolConfig(options), engineService: this.engineService },
    });
    this.sessionPool = this.coordinator.sessionPool;
    if (options.idleReleaseNow) this.sessionPool.setIdleClock(options.idleReleaseNow);
    this.sessionPool.registry.configureBundledSeeding({ bundledPartnersDir: options.bundledPartnersDir, seedOptionalBundled: options.stateDir !== undefined || options.dbPath !== undefined || options.bundledPartnersDir !== undefined });
    this.sessionPool.setPermissionPolicy(this.#settingsStore.getSettings().permissionPolicy);
    const durable = this.#initDurableQueueAndWake();
    this.pendingQueueStore = durable.pendingQueueStore;
    this.pendingQueueRecovery = durable.pendingQueueRecovery;
    this.managedHarnessStore = durable.managedHarnessStore;
    this.harnessCompletionWake = durable.harnessCompletionWake;
    this.managedHarnessManager = this.#initManagedHarnessManager(options);
    const { expertRuntime, partnerCrud, scheduler, sideQuestion } = this.#createAuxiliaryServices(options);
    this.#expertRuntime = expertRuntime;
    this.#partnerCrud = partnerCrud;
    this.#sideQuestion = sideQuestion;
    this.scheduler = scheduler;
    if (options.autoStartScheduler) this.scheduler.start(options.tickIntervalMs);
    this.#brokerWatchdog = this.#initBrokerWatchdog(options);
    this.idleReleaseWatcher = this.#initIdleReleaseWatcher(options);
    this.idleReleaseWatcher.start();
  }

  #initDurableQueueAndWake(): {
    pendingQueueStore: PendingQueueStore;
    pendingQueueRecovery: PendingQueueRecovery;
    managedHarnessStore: ManagedHarnessStore;
    harnessCompletionWake: HarnessCompletionWake;
  } {
    const pendingQueueStore = new PendingQueueStore(this.store.db);
    const pendingQueueRecovery = new PendingQueueRecovery({
      store: this.store,
      pendingStore: pendingQueueStore,
      sessionPool: this.sessionPool,
      subscribeStream: (listener) => this.coordinator.subscribeStream(listener),
      emitQueueUpdated: (conversationId, threadId) => this.coordinator.historyService.emitQueueUpdated(conversationId, threadId),
    });
    pendingQueueRecovery.bind();
    const managedHarnessStore = new ManagedHarnessStore(this.store.db);
    const harnessCompletionWake = new HarnessCompletionWake({
      store: this.store,
      managedStore: managedHarnessStore,
      sessionPool: this.sessionPool,
      emitQueueUpdated: (conversationId, threadId) => this.coordinator.historyService.emitQueueUpdated(conversationId, threadId),
    });
    return { pendingQueueStore, pendingQueueRecovery, managedHarnessStore, harnessCompletionWake };
  }

  #createAuxiliaryServices(options: MbotDaemonServiceOptions): {
    expertRuntime: ExpertRuntimeService;
    partnerCrud: PartnerCrudService;
    scheduler: RoutineScheduler;
    sideQuestion: SideQuestionService;
  } {
    const base = { store: this.store, sessionPool: this.sessionPool };
    return {
      expertRuntime: new ExpertRuntimeService({ ...base, blackboard: this.coordinator.blackboard, managedHarnessStore: this.managedHarnessStore }),
      partnerCrud: new PartnerCrudService({ ...base, settingsStore: this.#settingsStore }),
      scheduler: new RoutineScheduler({ ...base, emitStreamEvent: (input) => this.coordinator.emitStreamEvent(input) }),
      sideQuestion: new SideQuestionService({
        store: this.store, blackboardStore: this.sessionPool.blackboardStore, workspaceRoot: options.workspaceRoot,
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

  #initCompanionDistiller(options: MbotDaemonServiceOptions): CompanionDistillerService | undefined {
    const brokerBacked = Boolean(options.brokerClient)
      || (options.brokerMode ?? (options.adapters || options.daemon ? 'in-process' : 'auto')) === 'auto';
    if (!brokerBacked) return undefined;
    const sessionStore = new CompanionSessionStore(this.store.db);
    this.#companionRunner = new BrokerCompanionSessionRunner({
      getBrokerClient: () => this.sessionPool.ensureBrokerClient(),
      workspaceRoot: options.workspaceRoot,
      engineService: this.engineService,
      getSettings: () => this.#settingsStore.getSettings(),
      getSmartRoutes: () => this.sessionPool.smartRouteStore.listRoutes(),
      getCachedCatalog: () => this.engineService.getCachedModelsCatalog(),
      sessionStore,
      ...(options.idleReleaseNow ? { now: options.idleReleaseNow } : {}),
    });
    return new CompanionDistillerService({ runner: this.#companionRunner, sessionStore });
  }

  #initManagedHarnessManager(options: MbotDaemonServiceOptions): ManagedHarnessManager {
    const managerOptions: ManagedHarnessManagerOptions & {
      onRunSettled?: (run: ManagedHarnessRunRecord, touchedFiles: readonly string[]) => void;
    } = {
      managedStore: this.managedHarnessStore,
      sqliteStore: this.store,
      workspaceRoot: options.workspaceRoot,
      getBrokerClient: () => this.sessionPool.ensureBrokerClient(),
      emitStreamEvent: (input) => this.coordinator.emitStreamEvent(input),
      engineService: this.engineService,
      getSettings: () => this.#settingsStore.getSettings(),
      getSmartRoutes: () => this.sessionPool.smartRouteStore.listRoutes(),
      getCachedCatalog: () => this.engineService.getCachedModelsCatalog(),
      getPartnerPassiveModels: (partnerId) => this.sessionPool.registry.getPartnerManifest(partnerId)?.passiveModels,
      runtimeMcpHost: this.sessionPool.runtimeMcpHost,
      onRunSettled: (run, touchedFiles) => {
        if (run.parentConversationId && touchedFiles.length > 0) {
          this.coordinator.blackboard.recordManagedHarnessFootprint(run.parentConversationId, touchedFiles);
        }
        void this.harnessCompletionWake.handleRunSettled(run, touchedFiles);
      },
    };
    const manager = new ManagedHarnessManager(managerOptions);
    this.sessionPool.runtimeMcpHost.setHarnessBridgeFactory((ctx) =>
      manager.createToolBridge({
        conversationId: ctx.conversationId,
        threadId: null,
        partnerId: ctx.partnerId,
        cwd: ctx.workspaceRoot,
      }),
    );
    return manager;
  }

  #initBrokerWatchdog(options: MbotDaemonServiceOptions): BrokerReconnectWatchdog | undefined {
    if (!this.sessionPool.isBrokerBacked) return undefined;
    return createBrokerReconnectWatchdog({
      getClient: () => this.sessionPool.brokerClient,
      connect: () => connectBrokerClient({
        stateDir: this.sessionPool.stateDir,
        brokerCliPath: options.brokerCliPath,
        brokerEnv: options.brokerEnv,
      }),
      reconcile: async () => {
        const scopes = await this.sessionPool.reconcileBrokerSessions();
        await this.pendingQueueRecovery.recoverPendingQueues();
        const harnesses = await this.managedHarnessManager.reconcileRunningHarnesses();
        await this.harnessCompletionWake.sweepPendingNotifications();
        return scopes + harnesses;
      },
    });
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
      listRoutines: () => this.scheduler.listRoutines(),
      getConversation: (convId) => this.store.getConversation(convId),
      getBrokerClientIfConnected: () => this.sessionPool.brokerClient,
      hasKnownScopeDaemonSession: (id) => Boolean(this.store.getPartnerScopeSessionByDaemonId(id)),
      scanIntervalMs: options.idleReleaseScanIntervalMs,
      now: options.idleReleaseNow,
    });
  }

  startScheduler(tickIntervalMs?: number): void { this.scheduler.start(tickIntervalMs); }
  stopScheduler(): void { this.scheduler.stop(); }
  getHealth(): DaemonHealthSnapshot { return this.coordinator.getHealth(); }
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
  createPartner(input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord> { return this.#partnerCrud.createPartner(input); }
  updatePartner(partnerId: string, input: UpsertPartnerWithGrantsInput): Promise<PartnerDetailWithGrantsRecord> { return this.#partnerCrud.updatePartner(partnerId, input); }
  deletePartner(partnerId: string): Promise<DeletePartnerResult> { return this.#partnerCrud.deletePartner(partnerId); }
  listBundledPartners(): Promise<ListBundledPartnersResult> { return this.#partnerCrud.listBundledPartners(); }
  restoreBundledPartners(input?: RestoreBundledPartnersInput): Promise<RestoreBundledPartnersResult> { return this.#partnerCrud.restoreBundledPartners(input); }

  listCapabilities(): CapabilitiesSnapshot {
    return { skills: this.sessionPool.capabilityRegistry.listSkills(), mcpServers: this.sessionPool.capabilityRegistry.listMcpServers() };
  }
  getCapabilitySkill(id: string): SelfOwnedSkillDetail | undefined { return this.sessionPool.capabilityRegistry.getSkill(id); }
  upsertCapabilitySkill(input: UpsertCapabilitySkillInput): SelfOwnedSkillSummary { return this.sessionPool.capabilityRegistry.upsertSkill(input.id, input.content); }
  deleteCapabilitySkill(id: string): boolean { return this.sessionPool.capabilityRegistry.deleteSkill(id); }
  upsertCapabilityMcp(input: UpsertCapabilityMcpInput): SelfOwnedMcpServerEntry {
    return this.sessionPool.capabilityRegistry.upsertMcpServer(input.id, input.spec, { enabled: input.enabled, description: input.description, source: input.source });
  }
  deleteCapabilityMcp(id: string): boolean { return this.sessionPool.capabilityRegistry.deleteMcpServer(id); }
  scanLocalCapabilities(): LocalCapabilityCandidate[] { return scanLocalCapabilitiesFn(this.sessionPool.capabilityRegistry, this.#capabilityProbePaths); }
  importLocalCapabilities(input?: ImportCapabilitiesInput): ImportCapabilitiesResult { return importLocalCapabilitiesFn(this.sessionPool.capabilityRegistry, input, this.#capabilityProbePaths); }

  getConversationBlackboard(conversationId: string): ConversationBlackboardSnapshot { return this.coordinator.blackboard.getConversationBlackboard(conversationId); }
  getConversationCompanionSnapshot(conversationId: string): ConversationCompanionSnapshot { return this.coordinator.blackboard.getConversationCompanionSnapshot(conversationId); }
  getConversationExpertRuntime(conversationId: string): ConversationExpertRuntimeSnapshot { return this.#expertRuntime.getConversationExpertRuntime(conversationId); }
  pageBlackboardEntries(input: { conversationId: string; beforeSeq?: number; limit?: number; includeArchived?: boolean }): BlackboardPageResult {
    return this.coordinator.blackboard.pageBlackboardEntries(input);
  }
  createBlackboardDigest(input: CreateBlackboardDigestInput): BlackboardDigestRecord[] { return this.coordinator.blackboard.createBlackboardDigest(input); }
  patchBlackboardDigest(input: PatchBlackboardDigestInput): BlackboardDigestRecord[] { return this.coordinator.blackboard.patchBlackboardDigest(input); }
  compactConversationBlackboard(conversationId: string, options?: { force?: boolean }): Promise<CompactAndLearnResult> {
    return this.coordinator.blackboard.compactConversationBlackboard(conversationId, options);
  }
  askSideQuestion(conversationId: string, input: SideQuestionInput): Promise<SideQuestionResult> {
    return this.#sideQuestion.ask(conversationId, input);
  }
  setConversationDistillMode(conversationId: string, input: SetDistillModeInput): Promise<SetDistillModeResult> {
    return this.coordinator.setConversationDistillMode(conversationId, input);
  }

  listConversations(): ConversationRecord[] { return this.coordinator.listConversations(); }
  getConversation(conversationId: string): ConversationRecord | undefined { return this.coordinator.getConversation(conversationId); }
  createConversation(input: CreateConversationInput): Promise<ConversationRecord> { return this.coordinator.createConversation(input); }
  updateConversation(conversationId: string, input: UpdateConversationInput): Promise<ConversationRecord> { return this.coordinator.updateConversation(conversationId, input); }
  deleteConversation(conversationId: string, options?: { permanent?: boolean }): Promise<DeleteConversationResult> { return this.coordinator.deleteConversation(conversationId, options); }
  emptyConversationTrash(): Promise<EmptyTrashResult> { return this.coordinator.emptyConversationTrash(); }
  updateConversationRuntimeConfig(conversationId: string, patch: UpdateConversationRuntimeConfigInput): Promise<ConversationRecord> {
    return this.coordinator.updateConversationRuntimeConfig(conversationId, patch);
  }
  listThreads(conversationId: string): TopicThreadRecord[] { return this.coordinator.listThreads(conversationId); }
  createThread(input: CreateThreadInput): TopicThreadRecord { return this.coordinator.createThread(input); }
  listMessages(input: { conversationId: string; threadId?: string | null; afterRowId?: number; limit?: number }): ChatMessageRecord[] {
    return this.coordinator.listMessages(input);
  }
  postMessage(input: PostConversationMessageInput): Promise<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }> {
    return this.coordinator.postMessage(input);
  }
  listConversationQueue(conversationId: string, threadId?: string | null): ConversationQueueItem[] {
    return this.coordinator.historyService.listConversationQueue(conversationId, threadId);
  }
  updateConversationQueueItem(conversationId: string, messageId: string, input: UpdateConversationQueueItemInput): { item: ConversationQueueItem; items: ConversationQueueItem[] } {
    return this.coordinator.historyService.updateConversationQueueItem(conversationId, messageId, input);
  }
  cancelConversationQueueItem(conversationId: string, messageId: string, input: QueueItemTargetInput): { cancelled: boolean; items: ConversationQueueItem[] } {
    return this.coordinator.historyService.cancelConversationQueueItem(conversationId, messageId, input);
  }
  promoteConversationQueueItem(conversationId: string, messageId: string, input: QueueItemTargetInput): Promise<{ outcome: QueuePromoteOutcome; items: ConversationQueueItem[] }> {
    return this.coordinator.historyService.promoteConversationQueueItem(conversationId, messageId, input);
  }
  moveConversationQueueItem(conversationId: string, messageId: string, input: MoveConversationQueueItemInput): { items: ConversationQueueItem[] } {
    return this.coordinator.historyService.moveConversationQueueItem(conversationId, messageId, input);
  }
  previewConversationRewind(conversationId: string, input: RewindPreviewInput): Promise<RewindPreviewResult> {
    return this.coordinator.historyService.previewConversationRewind(conversationId, input);
  }
  commitConversationRewind(conversationId: string, input: RewindCommitInput): Promise<RewindCommitResult> {
    return this.coordinator.historyService.commitConversationRewind(conversationId, input);
  }
  forkConversation(conversationId: string, input: ForkConversationInput): Promise<{ conversation: ConversationRecord }> {
    return this.coordinator.historyService.forkConversation(conversationId, input);
  }
  steerSession(daemonSessionId: string, text: string, attachments?: readonly ImageAttachment[]): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    return this.coordinator.steerSession(daemonSessionId, text, attachments);
  }
  abortSession(daemonSessionId: string): Promise<void> { return this.coordinator.abortSession(daemonSessionId); }
  listPendingPermissions(conversationId?: string): PermissionTicketRecord[] { return this.coordinator.listPendingPermissions(conversationId); }
  listActiveTurns(conversationId?: string) { return this.coordinator.listActiveTurns(conversationId); }
  respondPermission(requestId: string, input: { optionId?: string; cancelled?: boolean }): Promise<PermissionTicketRecord> {
    return this.coordinator.respondPermission(requestId, input);
  }
  createTaskHandoff(input: CreateTaskHandoffInput): Promise<TaskHandoffRecord> { return this.coordinator.createTaskHandoff(input); }
  listTaskHandoffs(conversationId: string): TaskHandoffRecord[] { return this.coordinator.listTaskHandoffs(conversationId); }
  listRoutines(): RoutineRecord[] { return this.scheduler.listRoutines(); }
  createRoutine(input: CreateRoutineInput): RoutineRecord { return this.scheduler.createRoutine(input); }
  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord { return this.scheduler.updateRoutine(routineId, patch); }
  deleteRoutine(routineId: string): boolean { return this.scheduler.deleteRoutine(routineId); }
  triggerRoutineNow(routineId: string): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> { return this.scheduler.triggerRoutineNow(routineId); }
  spawnManagedHarness(input: SpawnManagedHarnessInput): Promise<ManagedHarnessRunRecord> { return this.managedHarnessManager.spawnManagedHarness(input); }
  listManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[] { return this.managedHarnessManager.listManagedHarnesses(conversationId); }
  getManagedHarness(runId: string): ManagedHarnessRunRecord | undefined { return this.managedHarnessManager.getManagedHarness(runId); }
  steerManagedHarness(runId: string, text: string): Promise<SteerManagedHarnessResult> { return this.managedHarnessManager.steerManagedHarness(runId, text); }
  abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord> { return this.managedHarnessManager.abortManagedHarness(runId); }
  waitManagedHarnesses(runIds: readonly string[], timeoutMs?: number): Promise<ManagedHarnessRunRecord[]> { return this.managedHarnessManager.waitManagedHarnesses(runIds, timeoutMs); }

  get isBrokerBacked(): boolean { return this.sessionPool.isBrokerBacked; }
  handleRuntimeMcpHttpRequest(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> { return this.sessionPool.runtimeMcpHost.handleExternalHttpRequest(req, res, token); }

  async reconcileBrokerSessions(): Promise<number> {
    const count = await this.sessionPool.reconcileBrokerSessions();
    await this.pendingQueueRecovery.recoverPendingQueues();
    const harnessCount = this.sessionPool.isBrokerBacked
      ? await this.managedHarnessManager.reconcileRunningHarnesses()
      : 0;
    await this.harnessCompletionWake.sweepPendingNotifications();
    this.#brokerWatchdog?.start();
    return count + harnessCount;
  }

  scanImports(): ImportCandidateSummary[] { return this.coordinator.scanImports(); }
  executeImport(input: ExecuteImportInput): Promise<ExecuteImportResult> { return this.coordinator.executeImport(input); }
  subscribeStream(listener: (envelope: DaemonStreamEnvelope) => void, options?: { afterSeq?: number; conversationId?: string }): () => void {
    return this.coordinator.subscribeStream(listener, options);
  }

  async close(options?: DaemonStopOptions): Promise<void> {
    this.idleReleaseWatcher.stop();
    this.#brokerWatchdog?.stop();
    this.scheduler.stop();
    this.pendingQueueRecovery.dispose();
    await this.#companionRunner?.closeAll(options);
    await this.managedHarnessManager.closeAll(options);
    await this.coordinator.close(options);
    if (this.#ownsStore) this.store.close();
  }
}
