/**
 * Purpose: Loopback MbotRuntimeMcpServer host binding CapabilityRegistry, MCP lifecycle, and GroupBlackboard.
 * Context: Provides a single loopback mbot-runtime HTTP MCP server with session-scoped CodemodeToolsApi bindings.
 * Exports/Usage: Export RuntimeMcpHost, deriveRuntimeSessionToken, createBlackboardReader, and RuntimeMcpHostOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../capabilities, and ../blackboard.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS,
  DefaultMcpLifecycleManager,
  MbotRuntimeMcpServer,
  McpToolResultBucket,
  StdioMcpPool,
  createCodemodeControlTools,
  createCodemodeToolsApi,
  isMbotControlAuthorized,
  type BlackboardEntry,
  type BlackboardReader,
  type CodemodeToolsApi,
  type ExternalSkillSource,
  type GroupDispatchToolBridge,
  type ManagedHarnessToolBridge,
  type MissingSessionResolver,
} from '@multiagent/agent-bridge';
import type {
  McpServerSpec,
  PartnerRuntimeSnapshot,
  PreparedMcpGatewaySession,
  ResolvedMcpGrant,
  RuntimeMcpBinding,
} from '@multiagent/agent-bridge/contracts';
import {
  GroupAffairsStore,
  buildProjectedEntry,
  compactAndLearn,
  projectBlackboardPayload,
  resolveConversationCwd,
  type GroupBlackboardStore,
} from '../blackboard/index.ts';
import type { AffairPatch, BlackboardEntryRecord } from '../blackboard/types.ts';
import type { BlackboardProjectionPreset } from '../blackboard/workflow-types.ts';
import type { CapabilityRegistryService } from '../capabilities/index.ts';
import type { DaemonWorkflowBlackboardFacade } from '../contracts-workflow.ts';
import type { MbotControlBridgeFactory } from './mbot-control-bridge.ts';
import { createWorkflowRuntimeBridge } from './workflow-blackboard-service.ts';

export interface HarnessBridgeContext {
  readonly partnerId: string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly workspaceRoot: string;
}

export type HarnessBridgeFactory = (ctx: HarnessBridgeContext) => ManagedHarnessToolBridge;
export type DispatchBridgeFactory = (ctx: HarnessBridgeContext & { readonly isManagedChild?: boolean }) => GroupDispatchToolBridge;

export interface RuntimeMcpHostOptions {
  readonly capabilityRegistry: CapabilityRegistryService;
  readonly blackboardStore: GroupBlackboardStore;
  readonly mcpLifecycle?: DefaultMcpLifecycleManager;
  readonly resultBucket?: McpToolResultBucket;
  readonly stdioPool?: StdioMcpPool;
  readonly createHarnessBridge?: HarnessBridgeFactory;
  readonly createControlBridge?: MbotControlBridgeFactory;
  readonly createDispatchBridge?: DispatchBridgeFactory;
  readonly resolveControlEnabled?: (partnerId: string) => boolean | undefined;
  readonly resolveConversationCwd?: (conversationId: string) => string | null;
  readonly workflowBlackboard?: DaemonWorkflowBlackboardFacade;
  readonly codemodeTimeoutMs?: number;
}

function toBridgeEntry(r: BlackboardEntryRecord): BlackboardEntry {
  return { seq: r.entrySeq, authorId: r.actorId, kind: 'turn', summary: r.summary, archived: r.archived, createdAt: r.createdAt };
}
type RuntimeBoardScope = { conversationId: string; threadId?: string | null };
const boardThread = (scope: RuntimeBoardScope | undefined, id?: string) => scope && scope.conversationId === id ? scope.threadId : null;
type WorkflowBlackboardRef =
  | DaemonWorkflowBlackboardFacade
  | (() => DaemonWorkflowBlackboardFacade | undefined);

function resolveFacadeRef(ref?: WorkflowBlackboardRef): DaemonWorkflowBlackboardFacade | undefined {
  return typeof ref === 'function' ? ref() : ref;
}

function readFilteredFallback(
  store: GroupBlackboardStore, scope: RuntimeBoardScope | undefined,
  input: { conversationId?: string; cwd?: string; fields?: readonly string[]; excludeFields?: readonly string[]; preset?: BlackboardProjectionPreset; entryLimit?: number; defaultConversationId: string },
): Record<string, unknown> {
  const convId = input.conversationId?.trim() || input.defaultConversationId;
  const limit = input.entryLimit && input.entryLimit > 0 ? Math.min(input.entryLimit, 200) : 20;
  const entries = store.listEntries(convId, { threadId: boardThread(scope, convId), archived: false, limit, order: 'desc' }).reverse().map((e) => buildProjectedEntry(e));
  const affairsStore = new GroupAffairsStore(store.db);
  const fullPayload: Record<string, unknown> = {
    conversationId: convId,
    leaseEpoch: store.getGroupLeaseEpoch(convId, boardThread(scope, convId)),
    boardRevision: affairsStore.getBoardRevision(convId),
    updatedAt: new Date().toISOString(),
    digests: {
      global: store.listDigests({ scopeType: 'global', status: 'active' }),
      workspace: store.listDigests({ scopeType: 'workspace', conversationId: convId, workspaceRoot: input.cwd, status: 'active' }),
      group: store.listDigests({ scopeType: 'group', conversationId: convId, status: 'active' }),
    },
    entries,
    cursors: store.listCursors(convId, boardThread(scope, convId)),
    affairs: affairsStore.listAffairs(convId),
  };
  return projectBlackboardPayload(fullPayload, { fields: input.fields, excludeFields: input.excludeFields, preset: input.preset });
}

function buildBlackboardReadMethods(
  store: GroupBlackboardStore,
  workflowBlackboardRef?: WorkflowBlackboardRef, scope?: RuntimeBoardScope,
): Pick<BlackboardReader, 'readFiltered' | 'patchAffairs' | 'page' | 'search' | 'raw'> {
  return {
    async readFiltered(input) {
      const wb = resolveFacadeRef(workflowBlackboardRef);
      if (wb) {
        const hasTarget = Boolean(input.conversationId?.trim() || input.cwd?.trim());
        return wb.readBlackboardFiltered({
          conversationId: hasTarget ? input.conversationId : input.defaultConversationId,
          threadId: boardThread(scope, hasTarget ? input.conversationId : input.defaultConversationId), cwd: input.cwd, fields: input.fields, excludeFields: input.excludeFields, preset: input.preset, entryLimit: input.entryLimit,
        });
      }
      return readFilteredFallback(store, scope, input);
    },
    async patchAffairs(conversationId, patches) {
      const wb = resolveFacadeRef(workflowBlackboardRef);
      const res = wb
        ? wb.patchConversationAffairs(conversationId, patches as readonly AffairPatch[])
        : new GroupAffairsStore(store.db).applyAffairPatches(conversationId, patches as readonly AffairPatch[]);
      if (!wb) store.projectBlackboardJson(conversationId, { affairs: res.affairs });
      return { affairs: res.affairs as unknown as Record<string, unknown>, applied: res.applied };
    },
    async page(input) {
      const res = store.pageEntries(input.conversationId, { threadId: boardThread(scope, input.conversationId), cursor: input.beforeSeq, limit: input.limit, includeArchived: input.includeArchived });
      return { entries: res.entries.map(toBridgeEntry), ...(res.nextCursor !== null ? { nextBeforeSeq: res.nextCursor } : {}) };
    },
    async search(input) {
      const res = store.searchBlackboard(input.query, { threadId: boardThread(scope, input.conversationId), conversationId: input.conversationId, limit: input.limit });
      return { entries: res.entries.map(toBridgeEntry) };
    },
    async raw(input) {
      const found = store.getRawEntry(input.conversationId, `E-${input.entrySeq}`, boardThread(scope, input.conversationId));
      return found ? toBridgeEntry(found) : null;
    },
  };
}

function buildBlackboardDigestMethods(
  store: GroupBlackboardStore, scope?: RuntimeBoardScope,
): Pick<BlackboardReader, 'listDigests' | 'applyDigestPatches' | 'compactAndLearn' | 'peerActivity'> {
  return {
    listDigests: async (input) => ({ digests: store.listDigests(input) }),
    applyDigestPatches: async (input) => ({ digests: store.applyDigestPatches(input.conversationId, input.patches) }),
    compactAndLearn: async (input) => compactAndLearn({ conversationId: input.conversationId, threadId: boardThread(scope, input.conversationId), store, force: input.force }),
    async peerActivity(params) {
      return store.queryPeerActivityIndex(params).map((row) => ({
        partnerId: row.partnerId, conversationId: row.conversationId, cwd: row.cwd ?? null,
        latestEntrySeq: row.entrySeq, fact: row.fact ?? row.summary, inferredIntent: row.inferredIntent ?? null,
        touchedFiles: [...row.touchedFiles], rawMessageId: null, createdAt: row.createdAt,
      }));
    },
  };
}

export function createBlackboardReader(
  store: GroupBlackboardStore,
  workflowBlackboardRef?: WorkflowBlackboardRef, scope?: RuntimeBoardScope,
): BlackboardReader {
  return {
    ...buildBlackboardReadMethods(store, workflowBlackboardRef, scope),
    ...buildBlackboardDigestMethods(store, scope),
  };
}

interface BoundSessionState {
  readonly token: string;
  readonly tools: CodemodeToolsApi;
  readonly preparedMcp: PreparedMcpGatewaySession;
  readonly binding: RuntimeMcpBinding;
}

function resolvePrivateSkillsDir(privateSkillsDir?: string, partnerDir?: string): string | undefined {
  if (privateSkillsDir) return path.resolve(privateSkillsDir);
  if (partnerDir) return path.join(path.resolve(partnerDir), 'skills');
  return undefined;
}

export function normalizeCanonicalThreadId(threadId?: string | null): string | null {
  return threadId?.trim() || null;
}

function buildRuntimeSessionKey(conversationId: string, partnerId: string, threadId?: string | null): string {
  const tid = normalizeCanonicalThreadId(threadId);
  return tid ? `${conversationId}::thread:${tid}::${partnerId}` : `${conversationId}::${partnerId}`;
}

function normalizeRuntimeScopeKey(scopeKey: string): string {
  const trimmed = scopeKey.trim();
  const parts = trimmed.split('::');
  return parts.length === 3 && parts[1] === 'main' ? `${parts[0]}::${parts[2]}` : trimmed;
}

function buildRuntimeMcpGrantAndBinding(sessionUrl: string): { binding: RuntimeMcpBinding; grant: ResolvedMcpGrant } {
  const spec = { type: 'http' as const, url: sessionUrl, warmup: true };
  const binding: RuntimeMcpBinding = { name: 'mbot-runtime', transport: 'http', effectiveSpec: spec, warmedUp: true, fallbackUsed: false };
  const configSha256 = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
  const grant: ResolvedMcpGrant = { name: 'mbot-runtime', source: 'shared', transport: 'http', spec, configSha256 };
  return { binding, grant };
}

export interface BindScopedSessionInput {
  readonly sessionKey: string;
  readonly toolsApi: CodemodeToolsApi;
  readonly token?: string;
}

export interface BindScopedSessionResult {
  readonly token: string;
  readonly mcpServerSpec: McpServerSpec;
  readonly binding: RuntimeMcpBinding;
  readonly grant: ResolvedMcpGrant;
}

export function deriveRuntimeSessionToken(conversationId: string, partnerId: string, threadId?: string | null): string {
  const digest = createHash('sha256').update(buildRuntimeSessionKey(conversationId, partnerId, threadId)).digest('hex').slice(0, 24);
  return `rt_${digest}`;
}

export function deriveScopedSessionToken(sessionKey: string): string {
  const digest = createHash('sha256').update(sessionKey).digest('hex').slice(0, 24);
  return `rs_${digest}`;
}

export class RuntimeMcpHost {
  readonly #capabilityRegistry: CapabilityRegistryService;
  readonly #blackboardStore: GroupBlackboardStore;
  readonly #blackboard: BlackboardReader;
  readonly #mcpLifecycle: DefaultMcpLifecycleManager;
  readonly #resultBucket: McpToolResultBucket;
  readonly #stdioPool: StdioMcpPool;
  readonly #sessions = new Map<string, BoundSessionState>();
  readonly #extraSkillsByScope = new Map<string, readonly ExternalSkillSource[]>();
  readonly #scopedSessions = new Map<string, string>();
  readonly #inflightRebinds = new Map<string, Promise<CodemodeToolsApi | undefined>>();
  readonly #server: MbotRuntimeMcpServer;
  #createHarnessBridge?: HarnessBridgeFactory;
  #createControlBridge?: MbotControlBridgeFactory;
  #createDispatchBridge?: DispatchBridgeFactory;
  #resolveControlEnabled?: (partnerId: string) => boolean | undefined;
  #resolveConversationCwd?: (conversationId: string) => string | null;
  #facadeCwdResolver?: (conversationId: string) => string | null;
  #workflowBlackboard?: DaemonWorkflowBlackboardFacade;
  #startPromise?: Promise<string>;

  constructor(options: RuntimeMcpHostOptions) {
    this.#capabilityRegistry = options.capabilityRegistry;
    this.#blackboardStore = options.blackboardStore;
    this.#workflowBlackboard = options.workflowBlackboard;
    this.#resolveConversationCwd = options.resolveConversationCwd;
    this.#blackboard = createBlackboardReader(options.blackboardStore, () => this.#workflowBlackboard);
    this.#resultBucket = options.resultBucket ?? new McpToolResultBucket();
    this.#stdioPool = options.stdioPool ?? new StdioMcpPool();
    this.#createHarnessBridge = options.createHarnessBridge;
    this.#createControlBridge = options.createControlBridge;
    this.#createDispatchBridge = options.createDispatchBridge;
    this.#resolveControlEnabled = options.resolveControlEnabled;
    this.#mcpLifecycle =
      options.mcpLifecycle ??
      new DefaultMcpLifecycleManager({
        onMcpToolResult: (entry) => this.#resultBucket.record(entry),
      });
    this.#server = new MbotRuntimeMcpServer({
      timeoutMs: options.codemodeTimeoutMs ?? DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS,
    });
  }

  get mcpLifecycle(): DefaultMcpLifecycleManager { return this.#mcpLifecycle; }
  get resultBucket(): McpToolResultBucket { return this.#resultBucket; }
  get stdioPool(): StdioMcpPool { return this.#stdioPool; }
  get blackboard(): BlackboardReader { return this.#blackboard; }
  get isExternalMode(): boolean { return this.#server.isExternalMode(); }

  setHarnessBridgeFactory(factory?: HarnessBridgeFactory): void {
    this.#createHarnessBridge = factory;
  }

  setControlBridgeFactory(
    factory?: MbotControlBridgeFactory,
    resolveControlEnabled?: (partnerId: string) => boolean | undefined,
  ): void {
    this.#createControlBridge = factory;
    this.#resolveControlEnabled = resolveControlEnabled;
  }

  setDispatchBridgeFactory(factory?: DispatchBridgeFactory): void {
    this.#createDispatchBridge = factory;
  }

  setWorkflowBlackboard(facade?: DaemonWorkflowBlackboardFacade): void {
    this.#workflowBlackboard = facade;
    const maybeResolver = (facade as { resolveConversationCwd?: (id: string) => string | null } | undefined)?.resolveConversationCwd;
    this.#facadeCwdResolver = typeof maybeResolver === 'function' ? maybeResolver : undefined;
  }

  setResolveConversationCwd(resolver?: (conversationId: string) => string | null): void {
    this.#resolveConversationCwd = resolver;
  }

  setTurnRequestedSkills(scopeKey: string, skills: readonly ExternalSkillSource[]): void {
    const key = normalizeRuntimeScopeKey(scopeKey);
    if (!key) return;
    if (skills.length === 0) this.#extraSkillsByScope.delete(key);
    else this.#extraSkillsByScope.set(key, [...skills]);
  }

  attachExternalBaseUrl(baseUrl: string): void {
    this.#server.setExternalBaseUrl(baseUrl);
    this.#startPromise = undefined;
  }

  async handleExternalHttpRequest(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
    await this.#server.handleHttpRequest(req, res, { tokenOverride: token });
  }

  setLazySessionResolver(resolver?: MissingSessionResolver): void {
    if (!resolver) {
      this.#server.setMissingSessionResolver(undefined);
      return;
    }
    this.#server.setMissingSessionResolver((token: string) => {
      const existing = this.#inflightRebinds.get(token);
      if (existing) return existing;
      const promise = Promise.resolve()
        .then(() => resolver(token))
        .finally(() => {
          this.#inflightRebinds.delete(token);
        });
      this.#inflightRebinds.set(token, promise);
      return promise;
    });
  }

  async ensureStarted(): Promise<string> {
    if (!this.#startPromise) {
      this.#startPromise = this.#server.start().then((info) => info.url);
    }
    return this.#startPromise;
  }

  async bindSession(input: {
    partnerId: string; conversationId: string; threadId?: string | null; workspaceRoot: string; snapshot: PartnerRuntimeSnapshot;
    partnerDir?: string; privateSkillsDir?: string; mbotControlEnabled?: boolean; isManagedChild?: boolean;
  }): Promise<{ token: string; binding: RuntimeMcpBinding; grant: ResolvedMcpGrant; tools: CodemodeToolsApi }> {
    await this.ensureStarted();
    const threadId = normalizeCanonicalThreadId(input.threadId);
    const key = buildRuntimeSessionKey(input.conversationId, input.partnerId, threadId);
    const prev = this.#sessions.get(key);
    if (prev) {
      this.#server.unregisterSession(prev.token);
      await prev.preparedMcp.dispose().catch(() => {});
    }

    const nonRuntimeGrants = input.snapshot.resolvedMcpServers.filter((g) => g.name !== 'mbot-runtime');
    const preparedMcp = await this.#mcpLifecycle.preparePartnerSession({
      ...input.snapshot,
      resolvedMcpServers: nonRuntimeGrants,
    });
    const token = deriveRuntimeSessionToken(input.conversationId, input.partnerId, threadId);
    const tools = this.#buildSessionToolsApi({ ...input, threadId }, preparedMcp);
    this.#server.registerSession(token, tools);
    const { binding, grant } = buildRuntimeMcpGrantAndBinding(this.#server.getSessionUrl(token));
    this.#sessions.set(key, { token, tools, preparedMcp, binding });
    return { token, binding, grant, tools };
  }

  #resolveSessionBridges(input: {
    partnerId: string; conversationId: string; threadId?: string | null; workspaceRoot: string;
    partnerDir?: string; privateSkillsDir?: string; mbotControlEnabled?: boolean; isManagedChild?: boolean;
  }) {
    const privateSkillsDir = resolvePrivateSkillsDir(input.privateSkillsDir, input.partnerDir);
    const threadId = normalizeCanonicalThreadId(input.threadId);
    const bridgeCtx = { partnerId: input.partnerId, conversationId: input.conversationId, threadId, workspaceRoot: input.workspaceRoot };
    const managedHarnesses = this.#createHarnessBridge?.(bridgeCtx);
    const effectiveControlEnabled = input.mbotControlEnabled ?? this.#resolveControlEnabled?.(input.partnerId);
    const allowControl = isMbotControlAuthorized({
      partnerId: input.partnerId, mbotControlEnabled: effectiveControlEnabled, isManagedChild: input.isManagedChild,
    });
    const controlBridge = allowControl ? this.#createControlBridge?.(bridgeCtx) : undefined;
    const dispatchBridge = this.#createDispatchBridge?.({ ...bridgeCtx, isManagedChild: input.isManagedChild });
    const workflow = this.#workflowBlackboard
      ? createWorkflowRuntimeBridge(this.#workflowBlackboard, input.conversationId, input.partnerId)
      : undefined;
    return { privateSkillsDir, managedHarnesses, effectiveControlEnabled, allowControl, controlBridge, dispatchBridge, workflow };
  }

  #buildSessionToolsApi(
    input: {
      partnerId: string; conversationId: string; threadId?: string | null; workspaceRoot: string; snapshot: PartnerRuntimeSnapshot;
      partnerDir?: string; privateSkillsDir?: string; mbotControlEnabled?: boolean; isManagedChild?: boolean;
    },
    preparedMcp: PreparedMcpGatewaySession,
  ): CodemodeToolsApi {
    const b = this.#resolveSessionBridges(input);
    const scopeKey = buildRuntimeSessionKey(input.conversationId, input.partnerId, input.threadId);
    return createCodemodeToolsApi({
      partnerId: input.partnerId, conversationId: input.conversationId, workspaceRoot: input.workspaceRoot,
      skillsRootDir: this.#capabilityRegistry.skillsDir, snapshot: input.snapshot, preparedMcp,
      stdioPool: this.#stdioPool, resultBucket: this.#resultBucket, blackboard: input.threadId ? createBlackboardReader(this.#blackboardStore, () => this.#workflowBlackboard, input) : this.#blackboard,
      extraSkills: () => this.#extraSkillsByScope.get(scopeKey) ?? [],
      ...(b.privateSkillsDir ? { privateSkillsDir: b.privateSkillsDir } : {}),
      ...(b.managedHarnesses ? { managedHarnesses: b.managedHarnesses } : {}),
      ...(b.effectiveControlEnabled !== undefined ? { mbotControlEnabled: b.effectiveControlEnabled } : {}),
      ...(input.isManagedChild !== undefined ? { isManagedChild: input.isManagedChild } : {}),
      ...(b.controlBridge ? { controlBridge: b.controlBridge } : {}),
      ...(b.dispatchBridge ? { dispatchBridge: b.dispatchBridge } : {}),
      ...(b.workflow ? { workflow: b.workflow } : {}),
      isCrossConvAuthorized: b.allowControl, currentConversationId: input.conversationId,
      currentCwd: this.#resolveConvCwd(input.conversationId) ?? input.workspaceRoot,
      isMbotControlAuthorized: b.allowControl, resolveConversationCwd: (convId: string) => this.#resolveConvCwd(convId),
      isReadonlyScout: false,
    });
  }

  #resolveConvCwd(conversationId: string): string | null {
    return this.#resolveConversationCwd?.(conversationId)
      ?? this.#facadeCwdResolver?.(conversationId)
      ?? resolveConversationCwd(this.#blackboardStore.db, conversationId);
  }

  async unbindSession(token: string): Promise<boolean> {
    const removed = this.#server.unregisterSession(token);
    for (const [key, state] of this.#sessions.entries()) {
      if (state.token === token) {
        this.#sessions.delete(key);
        this.#extraSkillsByScope.delete(key);
        await state.preparedMcp.dispose().catch(() => {});
        break;
      }
    }
    return removed;
  }

  async bindScopedSession(input: BindScopedSessionInput): Promise<BindScopedSessionResult> {
    await this.ensureStarted();
    const sessionKey = input.sessionKey.trim();
    if (!sessionKey) throw new Error('Scoped sessionKey must be non-empty.');
    const prevToken = this.#scopedSessions.get(sessionKey);
    if (prevToken) this.#server.unregisterSession(prevToken);
    const token = input.token?.trim() || deriveScopedSessionToken(sessionKey);
    const guardedToolsApi: CodemodeToolsApi = {
      ...input.toolsApi,
      ...createCodemodeControlTools({ partnerId: 'managed-child', isManagedChild: true }),
    };
    this.#server.registerSession(token, guardedToolsApi);
    this.#scopedSessions.set(sessionKey, token);
    const { binding, grant } = buildRuntimeMcpGrantAndBinding(this.#server.getSessionUrl(token));
    return { token, mcpServerSpec: binding.effectiveSpec, binding, grant };
  }

  unbindScopedSession(tokenOrKey: string): boolean {
    const trimmed = tokenOrKey.trim();
    if (!trimmed) return false;
    const byKey = this.#scopedSessions.get(trimmed);
    if (byKey) {
      this.#scopedSessions.delete(trimmed);
      return this.#server.unregisterSession(byKey);
    }
    for (const [key, token] of this.#scopedSessions.entries()) {
      if (token === trimmed) {
        this.#scopedSessions.delete(key);
        break;
      }
    }
    return this.#server.unregisterSession(trimmed);
  }

  getBinding(partnerId: string, conversationId: string, threadId?: string | null): RuntimeMcpBinding | undefined {
    return this.#sessions.get(buildRuntimeSessionKey(conversationId, partnerId, threadId))?.binding;
  }

  async close(): Promise<void> {
    for (const state of this.#sessions.values()) {
      this.#server.unregisterSession(state.token);
      await state.preparedMcp.dispose().catch(() => {});
    }
    this.#sessions.clear();
    this.#extraSkillsByScope.clear();
    for (const token of this.#scopedSessions.values()) {
      this.#server.unregisterSession(token);
    }
    this.#scopedSessions.clear();
    this.#inflightRebinds.clear();
    this.#stdioPool.dispose();
    this.#startPromise = undefined;
    await this.#server.close();
  }
}
