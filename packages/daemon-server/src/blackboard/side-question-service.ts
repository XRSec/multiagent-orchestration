/**
 * Purpose: Read-only zero-tool /btw side-question service backed by GroupBlackboardStore digests, affairs, recent root messages, and aux-model execution.
 * Context: Answers ephemeral side questions with SSE streaming, abort propagation, and isolated AGY launch without mutating main messages.
 * Exports/Usage: Export SideQuestionService, buildSideQuestionPrompt, SIDE_QUESTION_SYSTEM_PROMPT, and related types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ./side-question-materializer.ts.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type {
  HarnessId,
  HarnessSessionHandle,
  ImageAttachment,
  NormalizedToolCall,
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
  type SideQuestionStreamCallbacks,
  type SideQuestionToolStep,
  type SmartRouteRecord,
  type WorkbenchSettings,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { createEngineRouteSourceAvailabilityChecker, resolveHarnessForModel } from '../engines/model-harness-router.ts';
import { resolveManagedHarnessModelAndEnv, type ResolvedManagedHarnessModel } from '../orchestrator/managed-harness-helpers.ts';
import { GroupAffairsStore } from './group-affairs-store.ts';
import { GroupBlackboardStore } from './group-blackboard-store.ts';
import { trimMessageForDistiller } from './message-trimmer.ts';
import { prepareSideQuestionOpenRequest, resolveSideQuestionReadOnlyTools } from './side-question-materializer.ts';
import type { BlackboardAffairRecord, BlackboardDigestRecord } from './types.ts';

export const DEFAULT_SIDE_QUESTION_TIMEOUT_MS = 90_000;
const RECENT_ROOT_MESSAGES_LIMIT = 16;
const MAX_HISTORY_PAIRS = 12;
const MAX_ACTIVE_AFFAIRS = 16;

export const SIDE_QUESTION_SYSTEM_PROMPT = [
  'You are an ephemeral, read-only side-question assistant (/btw) for an active MBot conversation.',
  'Answer the user question directly and concisely using the provided conversation metadata, blackboard digests, active affairs, recent root messages, and prior side Q&A.',
  'You have NO tools and NO filesystem/MCP access; never claim to run commands or edit files.',
].join('\n');

export const SIDE_QUESTION_READONLY_SYSTEM_PROMPT = [
  'You are an ephemeral, read-only side-question assistant (/btw) for an active MBot conversation.',
  'Answer the user question directly and concisely using the provided conversation metadata, blackboard digests, active affairs, recent root messages, prior side Q&A, and any attached images.',
  'You may ONLY use your read-only inspection tools (reading files, searching code or directories, and fetching web content) to verify facts.',
  'Do NOT edit files, run shell commands, invoke MCP tools, or mutate the main conversation or memory.',
].join('\n');

export interface SideQuestionPromptExecutionInput {
  readonly conversationId: string;
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly harness: HarnessId;
  readonly model: string;
  readonly nativeTools: readonly string[];
  readonly mcpServers: Readonly<Record<string, unknown>>;
  readonly attachments?: readonly ImageAttachment[];
  readonly enableReadOnlyTools?: boolean;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onDelta?: (delta: string) => void;
  readonly onToolStep?: (step: SideQuestionToolStep) => void;
}

export type SideQuestionPromptExecutor = (
  input: SideQuestionPromptExecutionInput,
) => Promise<{ readonly answer: string; readonly model?: string | null }>;

export interface SideQuestionServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore?: GroupBlackboardStore;
  readonly affairsStore?: GroupAffairsStore;
  readonly stateDir?: string;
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

function createAbortError(message = 'Side question aborted.'): Error {
  return Object.assign(new Error(message), { name: 'AbortError', code: 'ABORTED', status: 499 });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

function formatDigestsSection(digests: readonly BlackboardDigestRecord[]): string {
  return digests.length === 0 ? '(none)' : digests.map((d) => `- [${d.keyId}] ${d.content}`).join('\n');
}

function formatAffairsSection(affairs: readonly BlackboardAffairRecord[] | undefined): string {
  if (!affairs || affairs.length === 0) return '';
  const lines = affairs.slice(0, MAX_ACTIVE_AFFAIRS).map((a) => {
    const owner = a.owner ? `, owner=${a.owner}` : '';
    return `- [${a.affairKey}] (${a.status}${owner}) ${a.title}`;
  });
  return `\n## Active Affairs\n${lines.join('\n')}\n`;
}

function formatMessagesSection(messages: readonly ChatMessageRecord[]): string {
  if (messages.length === 0) return '(none)';
  return messages.map((m) => `[${m.senderKind}:${m.senderId}] ${trimMessageForDistiller(m.content, m.id).text}`).join('\n');
}

function formatHistorySection(history: readonly SideQuestionHistoryItem[]): string {
  if (history.length === 0) return '';
  const pairs = history.slice(-MAX_HISTORY_PAIRS).map((item, idx) => `Q${idx + 1}: ${item.question}\nA${idx + 1}: ${item.answer}`).join('\n\n');
  return `\n## Prior Side Q&A\n${pairs}\n`;
}

export function buildSideQuestionPrompt(input: {
  readonly conversation: ConversationRecord;
  readonly digests: readonly BlackboardDigestRecord[];
  readonly affairs?: readonly BlackboardAffairRecord[];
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
    formatAffairsSection(input.affairs),
    `## Recent Root Messages (last ${RECENT_ROOT_MESSAGES_LIMIT}, trimmed)`,
    formatMessagesSection(input.recentMessages),
    formatHistorySection(input.history),
    '## Side Question (/btw)',
    input.question,
  ].join('\n');
}

function readExtraDirs(conversation: ConversationRecord): string[] {
  const raw = conversation.meta?.extraDirs;
  if (!Array.isArray(raw)) return [];
  return raw.map((d) => (typeof d === 'string' ? d.trim() : '')).filter(Boolean);
}

const TOOL_SUMMARY_ARG_KEYS = [
  'file_path', 'path', 'TargetFile', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'pattern', 'Query', 'query', 'url', 'Url',
] as const;

function formatToolStep(call: NormalizedToolCall): SideQuestionToolStep {
  const args = call.arguments;
  let summary: string | undefined;
  for (const key of TOOL_SUMMARY_ARG_KEYS) {
    const raw = args?.[key];
    if (typeof raw === 'string' && raw.trim()) {
      summary = raw.trim().slice(0, 160);
      break;
    }
  }
  return {
    toolName: call.toolName || call.canonicalName,
    ...(summary ? { summary } : {}),
    status: call.status,
  };
}

interface ExecuteHandleTurnInput {
  readonly handle: HarnessSessionHandle;
  readonly prompt: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly timeoutMs: number;
  readonly onDelta?: (delta: string) => void;
  readonly onToolStep?: (step: SideQuestionToolStep) => void;
  readonly signal?: AbortSignal;
}

function executeHandleTurn(input: ExecuteHandleTurnInput): Promise<string> {
  const { handle, prompt, attachments, timeoutMs, onDelta, onToolStep, signal } = input;
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    let textBuffer = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    const onAbort = () => { void handle.abort().catch(() => undefined); finish(createAbortError()); };
    const finish = (err?: Error, answer?: string) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      unsubscribe();
      if (err) reject(err);
      else resolve(answer ?? '');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    unsubscribe = handle.subscribe((event: NormalizedTurnEvent) => {
      if (event.kind === 'text_delta') { textBuffer += event.delta; onDelta?.(event.delta); }
      else if (event.kind === 'tool_call' || event.kind === 'tool_call_update') onToolStep?.(formatToolStep(event.call));
      else if (event.kind === 'turn_completed') finish(undefined, textBuffer);
      else if (event.kind === 'turn_error') finish(new Error(event.message || `Side question turn failed: ${event.code}`));
    }, { afterSeq: handle.getState().latestSeq });
    timer = setTimeout(() => { void handle.abort().catch(() => undefined); finish(new Error(`Side question timed out after ${timeoutMs}ms`)); }, Math.max(1, timeoutMs));
    void handle.sendPrompt({ text: prompt, ...(attachments?.length ? { attachments } : {}) })
      .catch((err: unknown) => finish(err instanceof Error ? err : new Error(String(err))));
  });
}

function resolveAltHarnessForDirectModel(requested: string | undefined, current: HarnessId): HarnessId {
  if (!requested || requested.startsWith('route:') || requested.includes('/')) return current;
  if (isModelValidForHarness(requested, current)) return current;
  const alt: HarnessId = current === 'agy' ? 'claude-code' : 'agy';
  return isModelValidForHarness(requested, alt) ? alt : current;
}

export class SideQuestionService {
  readonly #opts: SideQuestionServiceOptions;
  readonly #blackboardStore: GroupBlackboardStore;
  readonly #affairsStore: GroupAffairsStore;

  constructor(options: SideQuestionServiceOptions) {
    this.#opts = options;
    this.#blackboardStore = options.blackboardStore ?? new GroupBlackboardStore(options.store.db);
    this.#affairsStore = options.affairsStore ?? new GroupAffairsStore(options.store.db);
  }

  ask(conversationId: string, rawInput: SideQuestionInput): Promise<SideQuestionResult> {
    return this.#executeAsk(conversationId, rawInput);
  }

  askStream(conversationId: string, rawInput: SideQuestionInput, callbacks?: SideQuestionStreamCallbacks): Promise<SideQuestionResult> {
    return this.#executeAsk(conversationId, rawInput, callbacks);
  }

  async #executeAsk(conversationId: string, rawInput: SideQuestionInput, callbacks?: SideQuestionStreamCallbacks): Promise<SideQuestionResult> {
    throwIfAborted(callbacks?.signal);
    const parsed = SideQuestionInputSchema.parse(rawInput);
    const conversation = this.#opts.store.getConversation(conversationId);
    if (!conversation) throw Object.assign(new Error(`Conversation not found: ${conversationId}`), { status: 404, code: 'NOT_FOUND' });
    const startedAtMs = Date.now();
    const { prompt, contextSummary } = this.#assemblePrompt(conversation, parsed);
    const resolved = this.#resolveModelConfig(parsed.model);
    const enableReadOnlyTools = parsed.enableReadOnlyTools === true;
    const attachments = parsed.attachments?.length ? parsed.attachments : undefined;
    callbacks?.onMeta?.({
      model: resolved.resolvedModel ?? null,
      harness: resolved.harness,
      contextSummary,
      readOnlyToolsEnabled: enableReadOnlyTools,
    });
    const execution = await this.#runPrompt({
      conversationId, prompt, resolved, cwd: conversation.cwd || this.#opts.workspaceRoot,
      timeoutMs: this.#opts.timeoutMs ?? DEFAULT_SIDE_QUESTION_TIMEOUT_MS,
      ...(attachments ? { attachments } : {}),
      enableReadOnlyTools,
      signal: callbacks?.signal,
      onDelta: callbacks?.onDelta,
      onToolStep: callbacks?.onToolStep,
    });
    return {
      id: `btw_${randomUUID()}`, conversationId, question: parsed.question, answer: execution.answer.trim(),
      model: execution.model ?? resolved.resolvedModel ?? null, durationMs: Math.max(0, Date.now() - startedAtMs), createdAt: new Date().toISOString(),
    };
  }

  #listDigestsForConversation(conversation: ConversationRecord): BlackboardDigestRecord[] {
    const extraDirs = readExtraDirs(conversation);
    const primaryRoot = extraDirs[0] || conversation.cwd || undefined;
    const base = this.#blackboardStore.listDigests({
      conversationId: conversation.id, workspaceRoot: primaryRoot, status: 'active', includeGlobal: true, includeWorkspace: true,
    });
    if (extraDirs.length <= 1) return base;
    const seen = new Set(base.map((d) => d.id));
    const merged = [...base];
    for (const dir of extraDirs.slice(1)) {
      for (const digest of this.#blackboardStore.listDigests({ scopeType: 'workspace', workspaceRoot: dir, status: 'active' })) {
        if (!seen.has(digest.id)) { seen.add(digest.id); merged.push(digest); }
      }
    }
    return merged;
  }

  #assemblePrompt(conversation: ConversationRecord, parsed: ReturnType<typeof SideQuestionInputSchema.parse>) {
    const digests = this.#listDigestsForConversation(conversation);
    const affairsSnap = this.#affairsStore.listAffairs(conversation.id);
    const affairs = [...affairsSnap.inProgress, ...affairsSnap.awaitingVerify, ...affairsSnap.todo];
    const recentPage = this.#opts.store.listMessagesPage({
      conversationId: conversation.id, threadId: null, latest: true, limit: RECENT_ROOT_MESSAGES_LIMIT,
    });
    const prompt = buildSideQuestionPrompt({
      conversation, digests, affairs, recentMessages: recentPage.messages,
      history: (parsed.history ?? []).slice(-MAX_HISTORY_PAIRS), question: parsed.question,
    });
    return { prompt, contextSummary: { digestCount: digests.length, messageCount: recentPage.messages.length, affairCount: affairs.length } };
  }

  #resolveModelConfig(requestedModel?: string): ResolvedManagedHarnessModel {
    const settings = this.#opts.getSettings?.();
    const smartRoutes = this.#opts.getSmartRoutes?.() ?? [];
    const cachedCatalog = this.#opts.getCachedCatalog?.();
    const requested = requestedModel?.trim() || settings?.defaultAuxModel?.trim() || undefined;
    const defaultHarness = settings?.defaultHarness ?? this.#opts.defaultHarness ?? 'claude-code';
    const resolvedHarness = resolveHarnessForModel(
      requested, defaultHarness, cachedCatalog?.models, defaultHarness, smartRoutes, createEngineRouteSourceAvailabilityChecker(this.#opts.engineService),
    );
    const targetHarness = resolveAltHarnessForDirectModel(requested, resolvedHarness);
    return resolveManagedHarnessModelAndEnv({
      harness: targetHarness, model: requested, settings, smartRoutes, engineService: this.#opts.engineService, cachedCatalog,
    });
  }

  async #runPrompt(input: {
    readonly conversationId: string; readonly prompt: string; readonly resolved: ResolvedManagedHarnessModel;
    readonly cwd: string; readonly timeoutMs: number; readonly attachments?: readonly ImageAttachment[];
    readonly enableReadOnlyTools?: boolean; readonly signal?: AbortSignal;
    readonly onDelta?: (delta: string) => void; readonly onToolStep?: (step: SideQuestionToolStep) => void;
  }): Promise<{ readonly answer: string; readonly model?: string | null }> {
    throwIfAborted(input.signal);
    const enableReadOnlyTools = input.enableReadOnlyTools === true;
    const systemPrompt = enableReadOnlyTools ? SIDE_QUESTION_READONLY_SYSTEM_PROMPT : SIDE_QUESTION_SYSTEM_PROMPT;
    const nativeTools = enableReadOnlyTools ? resolveSideQuestionReadOnlyTools(input.resolved.harness) : [];
    if (this.#opts.executeZeroToolPrompt) {
      return this.#opts.executeZeroToolPrompt({
        conversationId: input.conversationId, prompt: input.prompt, systemPrompt,
        harness: input.resolved.harness, model: input.resolved.resolvedModel, nativeTools, mcpServers: {},
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        enableReadOnlyTools,
        cwd: input.cwd, timeoutMs: input.timeoutMs, signal: input.signal,
        onDelta: input.onDelta, onToolStep: input.onToolStep,
      });
    }
    if (!this.#opts.openSession) throw new Error('SideQuestionService requires either executeZeroToolPrompt or openSession.');
    const stateDir = this.#opts.stateDir?.trim() || path.join(this.#opts.workspaceRoot, '.mbot');
    const { request, agyAccountId } = prepareSideQuestionOpenRequest({
      daemonSessionId: `btw_${randomUUID()}`, conversationId: input.conversationId, cwd: input.cwd,
      stateDir, systemPrompt, resolved: input.resolved, engineService: this.#opts.engineService,
      enableReadOnlyTools,
    });
    const releaseLease = agyAccountId ? this.#opts.engineService?.agyAccountPool?.acquireLease(agyAccountId) : undefined;
    let handle: HarnessSessionHandle | undefined;
    try {
      handle = await this.#opts.openSession(request);
      if (input.signal?.aborted) throw createAbortError();
      const answer = await executeHandleTurn({
        handle, prompt: input.prompt, attachments: input.attachments, timeoutMs: input.timeoutMs,
        onDelta: input.onDelta, onToolStep: input.onToolStep, signal: input.signal,
      });
      return { answer, model: input.resolved.resolvedModel };
    } finally {
      await handle?.close().catch(() => undefined);
      releaseLease?.();
    }
  }
}
