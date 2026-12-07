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
  createCodemodeToolsApi,
  type BlackboardEntry,
  type BlackboardReader,
  type CodemodeToolsApi,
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
import { compactAndLearn, type GroupBlackboardStore } from '../blackboard/index.ts';
import type { BlackboardEntryRecord } from '../blackboard/types.ts';
import type { CapabilityRegistryService } from '../capabilities/index.ts';

export interface HarnessBridgeContext {
  readonly partnerId: string;
  readonly conversationId: string;
  readonly workspaceRoot: string;
}

export type HarnessBridgeFactory = (ctx: HarnessBridgeContext) => ManagedHarnessToolBridge;

export interface RuntimeMcpHostOptions {
  readonly capabilityRegistry: CapabilityRegistryService;
  readonly blackboardStore: GroupBlackboardStore;
  readonly mcpLifecycle?: DefaultMcpLifecycleManager;
  readonly resultBucket?: McpToolResultBucket;
  readonly stdioPool?: StdioMcpPool;
  readonly createHarnessBridge?: HarnessBridgeFactory;
  readonly codemodeTimeoutMs?: number;
}

function toBridgeEntry(record: BlackboardEntryRecord): BlackboardEntry {
  return {
    seq: record.entrySeq,
    authorId: record.actorId,
    kind: 'turn',
    summary: record.summary,
    archived: record.archived,
    createdAt: record.createdAt,
  };
}

export function createBlackboardReader(store: GroupBlackboardStore): BlackboardReader {
  return {
    async page(input) {
      const res = store.pageEntries(input.conversationId, {
        cursor: input.beforeSeq,
        limit: input.limit,
        includeArchived: input.includeArchived,
      });
      return {
        entries: res.entries.map(toBridgeEntry),
        ...(res.nextCursor !== null ? { nextBeforeSeq: res.nextCursor } : {}),
      };
    },
    async search(input) {
      const res = store.searchBlackboard(input.query, {
        conversationId: input.conversationId,
        limit: input.limit,
      });
      return { entries: res.entries.map(toBridgeEntry) };
    },
    async raw(input) {
      const found = store.getRawEntry(input.conversationId, `E-${input.entrySeq}`);
      return found ? toBridgeEntry(found) : null;
    },
    async listDigests(input) {
      return { digests: store.listDigests(input) };
    },
    async applyDigestPatches(input) {
      return { digests: store.applyDigestPatches(input.conversationId, input.patches) };
    },
    async compactAndLearn(input) {
      return compactAndLearn({ conversationId: input.conversationId, store, force: input.force });
    },
    async peerActivity(params) {
      return store.queryPeerActivityIndex(params).map((row) => ({
        partnerId: row.partnerId,
        conversationId: row.conversationId,
        cwd: row.cwd ?? null,
        latestEntrySeq: row.entrySeq,
        fact: row.fact ?? row.summary,
        inferredIntent: row.inferredIntent ?? null,
        touchedFiles: [...row.touchedFiles],
        rawMessageId: null,
        createdAt: row.createdAt,
      }));
    },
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

function buildRuntimeMcpGrantAndBinding(sessionUrl: string): {
  binding: RuntimeMcpBinding;
  grant: ResolvedMcpGrant;
} {
  const spec = { type: 'http' as const, url: sessionUrl, warmup: true };
  const binding: RuntimeMcpBinding = {
    name: 'mbot-runtime',
    transport: 'http',
    effectiveSpec: spec,
    warmedUp: true,
    fallbackUsed: false,
  };
  const configSha256 = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
  const grant: ResolvedMcpGrant = {
    name: 'mbot-runtime',
    source: 'shared',
    transport: 'http',
    spec,
    configSha256,
  };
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

export function deriveRuntimeSessionToken(conversationId: string, partnerId: string): string {
  const digest = createHash('sha256').update(`${conversationId}::${partnerId}`).digest('hex').slice(0, 24);
  return `rt_${digest}`;
}

export function deriveScopedSessionToken(sessionKey: string): string {
  const digest = createHash('sha256').update(sessionKey).digest('hex').slice(0, 24);
  return `rs_${digest}`;
}

export class RuntimeMcpHost {
  readonly #capabilityRegistry: CapabilityRegistryService;
  readonly #blackboard: BlackboardReader;
  readonly #mcpLifecycle: DefaultMcpLifecycleManager;
  readonly #resultBucket: McpToolResultBucket;
  readonly #stdioPool: StdioMcpPool;
  readonly #sessions = new Map<string, BoundSessionState>();
  readonly #scopedSessions = new Map<string, string>();
  readonly #inflightRebinds = new Map<string, Promise<CodemodeToolsApi | undefined>>();
  readonly #server: MbotRuntimeMcpServer;
  #createHarnessBridge?: HarnessBridgeFactory;
  #startPromise?: Promise<string>;

  constructor(options: RuntimeMcpHostOptions) {
    this.#capabilityRegistry = options.capabilityRegistry;
    this.#blackboard = createBlackboardReader(options.blackboardStore);
    this.#resultBucket = options.resultBucket ?? new McpToolResultBucket();
    this.#stdioPool = options.stdioPool ?? new StdioMcpPool();
    this.#createHarnessBridge = options.createHarnessBridge;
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
    partnerId: string;
    conversationId: string;
    workspaceRoot: string;
    snapshot: PartnerRuntimeSnapshot;
    partnerDir?: string;
    privateSkillsDir?: string;
  }): Promise<{ token: string; binding: RuntimeMcpBinding; grant: ResolvedMcpGrant; tools: CodemodeToolsApi }> {
    await this.ensureStarted();
    const key = `${input.conversationId}::${input.partnerId}`;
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
    const privateSkillsDir = resolvePrivateSkillsDir(input.privateSkillsDir, input.partnerDir);
    const token = deriveRuntimeSessionToken(input.conversationId, input.partnerId);
    const managedHarnesses = this.#createHarnessBridge?.({
      partnerId: input.partnerId,
      conversationId: input.conversationId,
      workspaceRoot: input.workspaceRoot,
    });
    const tools = createCodemodeToolsApi({
      partnerId: input.partnerId,
      conversationId: input.conversationId,
      workspaceRoot: input.workspaceRoot,
      skillsRootDir: this.#capabilityRegistry.skillsDir,
      ...(privateSkillsDir ? { privateSkillsDir } : {}),
      snapshot: input.snapshot,
      preparedMcp,
      stdioPool: this.#stdioPool,
      resultBucket: this.#resultBucket,
      blackboard: this.#blackboard,
      ...(managedHarnesses ? { managedHarnesses } : {}),
    });
    this.#server.registerSession(token, tools);
    const { binding, grant } = buildRuntimeMcpGrantAndBinding(this.#server.getSessionUrl(token));
    this.#sessions.set(key, { token, tools, preparedMcp, binding });
    return { token, binding, grant, tools };
  }

  async unbindSession(token: string): Promise<boolean> {
    const removed = this.#server.unregisterSession(token);
    for (const [key, state] of this.#sessions.entries()) {
      if (state.token === token) {
        this.#sessions.delete(key);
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
    this.#server.registerSession(token, input.toolsApi);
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

  getBinding(partnerId: string, conversationId: string): RuntimeMcpBinding | undefined {
    return this.#sessions.get(`${conversationId}::${partnerId}`)?.binding;
  }

  async close(): Promise<void> {
    for (const state of this.#sessions.values()) {
      this.#server.unregisterSession(state.token);
      await state.preparedMcp.dispose().catch(() => {});
    }
    this.#sessions.clear();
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
