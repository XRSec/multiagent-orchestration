/**
 * Purpose: Read-only zero-tool /btw side-question service backed by GroupBlackboardStore digests, recent root messages, and aux-model execution.
 * Context: Answers ephemeral side questions without mutating the main messages table, emitting main message SSE events, or interrupting active turns.
 * Exports/Usage: Export SideQuestionService, buildSideQuestionPrompt, SIDE_QUESTION_SYSTEM_PROMPT, and related types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ../db/sqlite-store.ts, ../orchestrator/managed-harness-helpers.ts.
 */
import { randomUUID } from 'node:crypto';
import { createDefaultBuiltInArtifact } from '@multiagent/agent-bridge';
import type {
  CompiledPartnerArtifact,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  SideQuestionInputSchema,
  type ChatMessageRecord,
  type ConversationRecord,
  type ModelsCatalogResponse,
  type SideQuestionHistoryItem,
  type SideQuestionInput,
  type SideQuestionResult,
  type SmartRouteRecord,
  type WorkbenchSettings,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { createEngineRouteSourceAvailabilityChecker, resolveHarnessForModel } from '../engines/model-harness-router.ts';
import {
  resolveManagedHarnessModelAndEnv,
  type ResolvedManagedHarnessModel,
} from '../orchestrator/managed-harness-helpers.ts';
import { GroupBlackboardStore } from './group-blackboard-store.ts';
import { trimMessageForDistiller } from './message-trimmer.ts';
import type { BlackboardDigestRecord } from './types.ts';

export const DEFAULT_SIDE_QUESTION_TIMEOUT_MS = 45_000;
const RECENT_ROOT_MESSAGES_LIMIT = 16;
const MAX_HISTORY_PAIRS = 12;

export const SIDE_QUESTION_SYSTEM_PROMPT = [
  'You are an ephemeral, read-only side-question assistant (/btw) for an active MBot conversation.',
  'Answer the user question directly and concisely using the provided conversation metadata, blackboard digests, recent root messages, and prior side Q&A.',
  'You have NO tools and NO filesystem/MCP access; never claim to run commands or edit files.',
].join('\n');

export interface SideQuestionPromptExecutionInput {
  readonly conversationId: string;
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly harness: HarnessId;
  readonly model: string;
  readonly nativeTools: readonly string[];
  readonly mcpServers: Readonly<Record<string, unknown>>;
  readonly cwd: string;
  readonly timeoutMs: number;
}

export type SideQuestionPromptExecutor = (
  input: SideQuestionPromptExecutionInput,
) => Promise<{ readonly answer: string; readonly model?: string | null }>;

export interface SideQuestionServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore?: GroupBlackboardStore;
  readonly workspaceRoot: string;
  readonly engineService?: EngineService;
  readonly getSettings?: () => WorkbenchSettings;
  readonly getSmartRoutes?: () => SmartRouteRecord[];
  readonly getCachedCatalog?: () => ModelsCatalogResponse | undefined;
  readonly defaultHarness?: HarnessId;
  readonly timeoutMs?: number;
  readonly openSession?: (request: OpenPartnerSessionRequest) => Promise<HarnessSessionHandle>;
  readonly executeZeroToolPrompt?: SideQuestionPromptExecutor;
}

type SideQuestionOpenRequest = OpenPartnerSessionRequest & {
  readonly nativeTools: readonly string[];
  readonly mcpServers: Readonly<Record<string, unknown>>;
};

function formatDigestsSection(digests: readonly BlackboardDigestRecord[]): string {
  if (digests.length === 0) return '(none)';
  return digests.map((d) => `- [${d.keyId}] ${d.content}`).join('\n');
}

function formatMessagesSection(messages: readonly ChatMessageRecord[]): string {
  if (messages.length === 0) return '(none)';
  return messages
    .map((m) => {
      const trimmed = trimMessageForDistiller(m.content, m.id).text;
      return `[${m.senderKind}:${m.senderId}] ${trimmed}`;
    })
    .join('\n');
}

function formatHistorySection(history: readonly SideQuestionHistoryItem[]): string {
  if (history.length === 0) return '';
  const pairs = history
    .slice(-MAX_HISTORY_PAIRS)
    .map((item, idx) => `Q${idx + 1}: ${item.question}\nA${idx + 1}: ${item.answer}`)
    .join('\n\n');
  return `\n## Prior Side Q&A\n${pairs}\n`;
}

export function buildSideQuestionPrompt(input: {
  readonly conversation: ConversationRecord;
  readonly digests: readonly BlackboardDigestRecord[];
  readonly recentMessages: readonly ChatMessageRecord[];
  readonly history: readonly SideQuestionHistoryItem[];
  readonly question: string;
}): string {
  return [
    '## Conversation Context (Read-Only)',
    `Title: ${input.conversation.title}`,
    `Workspace CWD: ${input.conversation.cwd}`,
    '',
    '## Active Blackboard Digests (G/W/S/U)',
    formatDigestsSection(input.digests),
    '',
    `## Recent Root Messages (last ${RECENT_ROOT_MESSAGES_LIMIT}, trimmed)`,
    formatMessagesSection(input.recentMessages),
    formatHistorySection(input.history),
    '## Side Question (/btw)',
    input.question,
  ].join('\n');
}

function buildZeroToolArtifact(harness: HarnessId, model: string): CompiledPartnerArtifact {
  const base = createDefaultBuiltInArtifact({
    partnerId: 'side_question',
    harness,
    harnessModel: model,
    useDefaultAgent: false,
  });
  return {
    ...base,
    useDefaultAgent: false,
    subagentSpec: {
      ...base.subagentSpec,
      systemPrompt: SIDE_QUESTION_SYSTEM_PROMPT,
      enableWriteTools: false,
      enableMcpTools: false,
    },
    snapshot: {
      ...base.snapshot,
      allowedNativeTools: [],
      resolvedMcpServers: [],
    },
  };
}

function executeHandleTurn(
  handle: HarnessSessionHandle,
  prompt: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let textBuffer = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    const finish = (err?: Error, answer?: string) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
      if (err) reject(err);
      else resolve(answer ?? '');
    };
    const afterSeq = handle.getState().latestSeq;
    unsubscribe = handle.subscribe((event: NormalizedTurnEvent) => {
      if (event.kind === 'text_delta') textBuffer += event.delta;
      else if (event.kind === 'turn_completed') finish(undefined, textBuffer);
      else if (event.kind === 'turn_error') finish(new Error(event.message || `Side question turn failed: ${event.code}`));
    }, { afterSeq });
    timer = setTimeout(() => finish(new Error(`Side question timed out after ${timeoutMs}ms`)), Math.max(1, timeoutMs));
    void handle.sendPrompt({ text: prompt }).catch((err: unknown) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

export class SideQuestionService {
  readonly #opts: SideQuestionServiceOptions;
  readonly #blackboardStore: GroupBlackboardStore;

  constructor(options: SideQuestionServiceOptions) {
    this.#opts = options;
    this.#blackboardStore = options.blackboardStore ?? new GroupBlackboardStore(options.store.db);
  }

  async ask(conversationId: string, rawInput: SideQuestionInput): Promise<SideQuestionResult> {
    const parsed = SideQuestionInputSchema.parse(rawInput);
    const conversation = this.#opts.store.getConversation(conversationId);
    if (!conversation) {
      throw Object.assign(new Error(`Conversation not found: ${conversationId}`), {
        status: 404,
        code: 'NOT_FOUND',
      });
    }
    const startedAtMs = Date.now();
    const prompt = this.#assemblePrompt(conversation, parsed);
    const resolved = this.#resolveModelConfig();
    const execution = await this.#runPrompt({
      conversationId,
      prompt,
      resolved,
      cwd: conversation.cwd || this.#opts.workspaceRoot,
      timeoutMs: this.#opts.timeoutMs ?? DEFAULT_SIDE_QUESTION_TIMEOUT_MS,
    });
    return {
      id: `btw_${randomUUID()}`,
      conversationId,
      question: parsed.question,
      answer: execution.answer.trim(),
      model: execution.model ?? resolved.resolvedModel ?? null,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      createdAt: new Date().toISOString(),
    };
  }

  #assemblePrompt(conversation: ConversationRecord, parsed: ReturnType<typeof SideQuestionInputSchema.parse>): string {
    const digests = this.#blackboardStore.listDigests({
      conversationId: conversation.id,
      workspaceRoot: conversation.cwd || undefined,
      status: 'active',
      includeGlobal: true,
      includeWorkspace: true,
    });
    const recentPage = this.#opts.store.listMessagesPage({
      conversationId: conversation.id,
      threadId: null,
      latest: true,
      limit: RECENT_ROOT_MESSAGES_LIMIT,
    });
    return buildSideQuestionPrompt({
      conversation,
      digests,
      recentMessages: recentPage.messages,
      history: (parsed.history ?? []).slice(-MAX_HISTORY_PAIRS),
      question: parsed.question,
    });
  }

  #resolveModelConfig(): ResolvedManagedHarnessModel {
    const settings = this.#opts.getSettings?.();
    const smartRoutes = this.#opts.getSmartRoutes?.() ?? [];
    const cachedCatalog = this.#opts.getCachedCatalog?.();
    const requestedAuxModel = settings?.defaultAuxModel?.trim() || undefined;
    const defaultHarness = this.#opts.defaultHarness ?? 'claude-code';
    const targetHarness = resolveHarnessForModel(
      requestedAuxModel,
      defaultHarness,
      cachedCatalog?.models,
      defaultHarness,
      smartRoutes,
      createEngineRouteSourceAvailabilityChecker(this.#opts.engineService),
    );
    return resolveManagedHarnessModelAndEnv({
      harness: targetHarness,
      model: requestedAuxModel,
      settings,
      smartRoutes,
      engineService: this.#opts.engineService,
      cachedCatalog,
    });
  }

  async #runPrompt(input: {
    readonly conversationId: string;
    readonly prompt: string;
    readonly resolved: ResolvedManagedHarnessModel;
    readonly cwd: string;
    readonly timeoutMs: number;
  }): Promise<{ readonly answer: string; readonly model?: string | null }> {
    if (this.#opts.executeZeroToolPrompt) {
      return this.#opts.executeZeroToolPrompt({
        conversationId: input.conversationId,
        prompt: input.prompt,
        systemPrompt: SIDE_QUESTION_SYSTEM_PROMPT,
        harness: input.resolved.harness,
        model: input.resolved.resolvedModel,
        nativeTools: [],
        mcpServers: {},
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
      });
    }
    if (!this.#opts.openSession) {
      throw new Error('SideQuestionService requires either executeZeroToolPrompt or openSession.');
    }
    const daemonSessionId = `btw_${randomUUID()}`;
    const request: SideQuestionOpenRequest = {
      daemonSessionId,
      sessionId: daemonSessionId,
      artifact: buildZeroToolArtifact(input.resolved.harness, input.resolved.resolvedModel),
      cwd: input.cwd,
      sessionRole: 'ephemeral',
      sessionMode: 'custom-partner',
      useDefaultAgent: false,
      nativeTools: [],
      mcpServers: {},
      effortLevel: 'low',
      permissionPolicy: 'auto-allow',
      permissionMode: 'bypass',
      modelOverride: input.resolved.resolvedModel,
      ...(input.resolved.binaryPathOverride ? { binaryPathOverride: input.resolved.binaryPathOverride } : {}),
      ...(input.resolved.extraEnv ? { extraEnv: input.resolved.extraEnv } : {}),
    };
    const handle = await this.#opts.openSession(request);
    try {
      const answer = await executeHandleTurn(handle, input.prompt, input.timeoutMs);
      return { answer, model: input.resolved.resolvedModel };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
