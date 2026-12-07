/**
 * Purpose: Coordinates session import scanning, trajectory DB persistence, partner materialization, and handoff continuation.
 * Context: Implements /api/imports/{scan,execute} and pendingImportHandoff native-resume -> deterministic-handoff fallback.
 * Exports/Usage: Export ImportHandoffCoordinator and SessionLaunchSpec from './import-handoff-coordinator.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/*, and ../imports/*.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createDefaultBuiltInArtifact } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact, HarnessId } from '@multiagent/agent-bridge/contracts';
import {
  ExecuteImportInputSchema,
  type ConversationMemberRecord,
  type ConversationRecord,
  type DaemonStreamPayload,
  type ExecuteImportInput,
  type ExecuteImportResult,
  type RegisteredPartnerRecord,
  type SessionImportRecord,
} from '../contracts.ts';
import type { DaemonImportStore } from '../db/import-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import {
  buildDeterministicHandoffPrompt,
  hasExternalPresenceLock,
  normalizeImportSourceId,
  parseImportSession,
  resolveAntigravityVariantDir,
  resolveImportSourceRoots,
  scanImportCandidates,
  type HandoffHistoryTurn,
  type ImportCandidateSummary,
  type ImportSourceId,
  type ImportSourceRoots,
  type MessageTrajectoryMeta,
  type ResolvedPartnerSeed,
} from '../imports/index.ts';

export interface SessionLaunchSpec {
  artifact?: CompiledPartnerArtifact;
  useDefaultAgent: boolean;
  modelOverride?: string;
}

export interface EnsureImportSessionInput {
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  harness: HarnessId;
  cwd: string;
  launchOverride: SessionLaunchSpec & {
    resumeExternalSessionId?: string;
    forkSession?: boolean;
    appDataDir?: string;
    forceFresh?: boolean;
  };
}

export interface ImportHandoffCoordinatorOptions {
  store: DaemonSqliteStore;
  importStore: DaemonImportStore;
  stateDir: string;
  workspaceRoot: string;
  roots?: ImportSourceRoots;
  compileLocalPartner: (partnerId: string, harness: HarnessId, cwd: string) => Promise<CompiledPartnerArtifact>;
  ensureScopeSession: (input: EnsureImportSessionInput) => Promise<void>;
  emitStreamEvent?: (input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: DaemonStreamPayload }) => void;
}

function formatSourceLabel(source: ImportSourceId): string {
  return source === 'antigravity' ? 'Antigravity' : 'Claude Code';
}

function toHandoffTurns(
  store: DaemonSqliteStore,
  conversationId: string,
  excludeMessageId: string,
): HandoffHistoryTurn[] {
  const rows = store.listMessages({ conversationId, threadId: null, limit: 1_000 });
  return rows
    .filter((m) => m.id !== excludeMessageId)
    .map((m) => ({
      senderKind: m.senderKind,
      senderId: m.senderId,
      content: m.content,
      createdAt: m.createdAt,
      ...(m.meta?.trajectory ? { meta: { trajectory: m.meta.trajectory as MessageTrajectoryMeta } } : {}),
    }));
}

async function writeMaterializedPartnerFiles(
  statePartnersDir: string,
  seed: ResolvedPartnerSeed,
  harness: HarnessId,
): Promise<void> {
  const partnerDir = path.join(statePartnersDir, seed.partnerId);
  await fs.mkdir(partnerDir, { recursive: true });
  const manifest = {
    id: seed.partnerId,
    name: seed.name,
    description: seed.description,
    modelTier: 'inherit',
    ...(seed.modelOverride ? { harnessModels: { [harness]: seed.modelOverride } } : {}),
    mainAgent: true,
    subagent: true,
    inheritCustomizations: false,
    nativeTools: seed.tools.length > 0 ? [...seed.tools] : ['read_file'],
    skillMode: 'allowlist',
    skills: [...seed.skills],
    mcpMode: 'allowlist',
    mcpServers: [],
  };
  await fs.writeFile(path.join(partnerDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await fs.writeFile(path.join(partnerDir, 'SOUL.md'), `${seed.soulMarkdown || `# ${seed.name}\n`}`, 'utf8');
}

export class ImportHandoffCoordinator {
  readonly #store: DaemonSqliteStore;
  readonly #importStore: DaemonImportStore;
  readonly #stateDir: string;
  readonly #workspaceRoot: string;
  readonly #roots?: ImportSourceRoots;
  readonly #compileLocalPartner: ImportHandoffCoordinatorOptions['compileLocalPartner'];
  readonly #ensureScopeSession: ImportHandoffCoordinatorOptions['ensureScopeSession'];
  readonly #emitStreamEvent?: ImportHandoffCoordinatorOptions['emitStreamEvent'];

  constructor(options: ImportHandoffCoordinatorOptions) {
    this.#store = options.store;
    this.#importStore = options.importStore;
    this.#stateDir = path.resolve(options.stateDir);
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    this.#roots = options.roots;
    this.#compileLocalPartner = options.compileLocalPartner;
    this.#ensureScopeSession = options.ensureScopeSession;
    this.#emitStreamEvent = options.emitStreamEvent;
  }

  scanImports(): ImportCandidateSummary[] {
    const importedExternalIds = this.#importStore.getImportedExternalIdMap();
    return scanImportCandidates({ roots: this.#roots, importedExternalIds });
  }

  async executeImport(input: ExecuteImportInput): Promise<ExecuteImportResult> {
    const parsed = ExecuteImportInputSchema.parse(input);
    const normalizedSource = normalizeImportSourceId(parsed.source);
    const existing = this.#importStore.getSessionImportBySource(normalizedSource, parsed.externalId);
    if (existing && !parsed.forceReimport) {
      const conversation = this.#store.getConversation(existing.conversationId);
      if (conversation && conversation.trashedAt === null) {
        return this.toExecuteResult(conversation, existing);
      }
    }

    const { bundle, partnerSeed } = parseImportSession({
      source: normalizedSource,
      externalId: parsed.externalId,
      roots: this.#roots,
    });
    const cwd = bundle.candidate.cwd.trim() || this.#workspaceRoot;
    await this.ensurePartnerMaterialized(partnerSeed, bundle.harness, cwd);

    const saved = this.persistImportedConversation({
      source: normalizedSource,
      bundle,
      partnerSeed,
      cwd,
      replaceConversationId: existing && parsed.forceReimport ? existing.conversationId : undefined,
    });
    if (saved.replacedConversationId) {
      this.#emitStreamEvent?.({
        conversationId: saved.replacedConversationId,
        payload: { type: 'conversation_deleted', conversationId: saved.replacedConversationId },
      });
    }
    this.#emitStreamEvent?.({
      conversationId: saved.conversation.id,
      payload: { type: 'conversation_upserted', conversation: saved.conversation },
    });
    return this.toExecuteResult(saved.conversation, saved.importRecord);
  }

  private persistImportedConversation(input: {
    source: ImportSourceId;
    bundle: import('../imports/types.ts').ParsedSessionBundle;
    partnerSeed: ResolvedPartnerSeed;
    cwd: string;
    replaceConversationId?: string;
  }): { conversation: ConversationRecord; importRecord: SessionImportRecord; replacedConversationId?: string } {
    const now = new Date().toISOString();
    const convId = `conv_${randomUUID()}`;
    return this.#store.withTransaction(() => {
      const replacedConversationId = input.replaceConversationId && this.#store.getConversation(input.replaceConversationId)
        ? input.replaceConversationId
        : undefined;
      if (input.replaceConversationId) this.#importStore.deleteConversationForReimport(input.replaceConversationId);
      const conversation = this.#store.createConversation({
        id: convId, kind: 'dm', title: input.bundle.candidate.title, replyMode: 'all', cwd: input.cwd, keepAlive: true,
        members: [{ conversationId: convId, partnerId: input.partnerSeed.partnerId, harness: input.bundle.harness, role: 'lead', position: 0, lastSeenSeq: 0 }],
        archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
      });
      const inserted = this.#importStore.batchAppendImportedMessages(convId, input.bundle.messages);
      const importRecord = this.#importStore.upsertSessionImport({
        importId: `imp_${randomUUID()}`, source: input.source, externalId: input.bundle.candidate.externalId,
        conversationId: convId, partnerId: input.partnerSeed.partnerId, harness: input.bundle.harness, cwd: input.cwd,
        useDefaultAgent: input.partnerSeed.useDefaultAgent, detectedAgent: input.bundle.candidate.detectedAgent,
        model: input.bundle.candidate.model, appDataDir: input.bundle.candidate.appDataDir,
        hasGlobalAgentFile: input.partnerSeed.hasGlobalAgentFile, pendingImportHandoff: true,
        importedMessageCount: inserted.length, importedToolCallCount: input.bundle.totalToolCallCount,
        createdAt: now, updatedAt: now,
      });
      return { conversation, importRecord, replacedConversationId };
    });
  }

  resolveSessionLaunchSpec(input: {
    conversationId: string;
    partnerId: string;
    harness: HarnessId;
  }): SessionLaunchSpec | undefined {
    const rec = this.#importStore.getSessionImportByConversationId(input.conversationId);
    if (rec && rec.partnerId === input.partnerId) {
      if (rec.useDefaultAgent || rec.hasGlobalAgentFile) {
        const slug = rec.useDefaultAgent ? rec.partnerId : (rec.detectedAgent ?? rec.partnerId);
        return {
          artifact: createDefaultBuiltInArtifact({
            partnerId: slug,
            harness: input.harness,
            harnessModel: rec.model ?? undefined,
            useDefaultAgent: rec.useDefaultAgent,
          }),
          useDefaultAgent: rec.useDefaultAgent,
          ...(rec.model ? { modelOverride: rec.model } : {}),
        };
      }
      return { useDefaultAgent: false, ...(rec.model ? { modelOverride: rec.model } : {}) };
    }
    if (input.partnerId === 'default-agy' || input.partnerId === 'default-claude') {
      return {
        artifact: createDefaultBuiltInArtifact({ partnerId: input.partnerId, harness: input.harness, useDefaultAgent: true }),
        useDefaultAgent: true,
      };
    }
    return undefined;
  }

  async prepareFirstTurnHandoff(input: {
    conversation: ConversationRecord;
    threadId: string | null;
    member: ConversationMemberRecord;
    harness: HarnessId;
    userMessageId: string;
    rawUserContent: string;
    basePromptText: string;
  }): Promise<string> {
    if (input.threadId !== null) return input.basePromptText;
    const rec = this.#importStore.getSessionImportByConversationId(input.conversation.id);
    if (!rec || !rec.pendingImportHandoff) return input.basePromptText;

    const launchSpec = this.resolveSessionLaunchSpec({
      conversationId: input.conversation.id,
      partnerId: input.member.partnerId,
      harness: input.harness,
    }) ?? { useDefaultAgent: rec.useDefaultAgent, ...(rec.model ? { modelOverride: rec.model } : {}) };

    if (await this.tryNativeResume(rec, input.conversation.cwd, input.member.partnerId, input.harness, launchSpec)) {
      this.#importStore.markImportHandoffCompleted(input.conversation.id);
      return input.basePromptText;
    }

    await this.#ensureScopeSession({
      conversationId: input.conversation.id,
      threadId: null,
      partnerId: input.member.partnerId,
      harness: input.harness,
      cwd: input.conversation.cwd,
      launchOverride: { ...launchSpec, forceFresh: true },
    });
    const history = toHandoffTurns(this.#store, input.conversation.id, input.userMessageId);
    const handoffPrompt = buildDeterministicHandoffPrompt({
      cwd: input.conversation.cwd,
      newUserMessage: input.rawUserContent,
      history,
      sourceEngineLabel: formatSourceLabel(rec.source),
      targetEngineLabel: `${input.harness} (${input.member.partnerId})`,
    });
    this.#importStore.markImportHandoffCompleted(input.conversation.id);
    return handoffPrompt;
  }

  private async tryNativeResume(
    rec: SessionImportRecord,
    cwd: string,
    partnerId: string,
    harness: HarnessId,
    launchSpec: SessionLaunchSpec,
  ): Promise<boolean> {
    if (harness !== rec.harness) return false;
    let appDataDir: string | undefined;
    if (rec.source === 'antigravity') {
      const roots = resolveImportSourceRoots(this.#roots);
      const variantDir = resolveAntigravityVariantDir(roots, rec.appDataDir);
      if (hasExternalPresenceLock(variantDir, rec.externalId)) return false;
      appDataDir = rec.appDataDir?.trim() || 'antigravity';
    }
    try {
      await this.#ensureScopeSession({
        conversationId: rec.conversationId,
        threadId: null,
        partnerId,
        harness,
        cwd,
        launchOverride: {
          ...launchSpec,
          resumeExternalSessionId: rec.externalId,
          forkSession: harness === 'claude-code',
          ...(appDataDir ? { appDataDir } : {}),
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  private async ensurePartnerMaterialized(
    seed: ResolvedPartnerSeed,
    harness: HarnessId,
    cwd: string,
  ): Promise<void> {
    if (seed.useDefaultAgent) {
      this.upsertBuiltInOrGlobalPartner(seed, harness, true, [], []);
      return;
    }

    await writeMaterializedPartnerFiles(path.join(this.#stateDir, 'partners'), seed, harness);
    if (seed.hasGlobalAgentFile) {
      this.upsertBuiltInOrGlobalPartner(seed, harness, false, [...seed.tools], [...seed.skills]);
      return;
    }

    if (this.#store.getPartner(seed.partnerId)) return;
    const compiled = await this.#compileLocalPartner(seed.partnerId, harness, cwd);
    const record: RegisteredPartnerRecord = {
      partnerId: seed.partnerId,
      name: seed.name,
      description: seed.description,
      defaultHarness: harness,
      modelTier: 'inherit',
      allowedTools: [...compiled.snapshot.allowedNativeTools],
      skills: [...seed.skills],
      mcpServers: [],
      runtimeEpochSha256: compiled.snapshot.runtimeEpochSha256,
      updatedAt: new Date().toISOString(),
    };
    this.#store.upsertPartner(record);
  }

  private upsertBuiltInOrGlobalPartner(
    seed: ResolvedPartnerSeed,
    harness: HarnessId,
    useDefaultAgent: boolean,
    allowedTools: string[],
    skills: string[],
  ): void {
    const builtIn = createDefaultBuiltInArtifact({
      partnerId: seed.partnerId,
      harness,
      harnessModel: seed.modelOverride ?? undefined,
      useDefaultAgent,
    });
    this.#store.upsertPartner({
      partnerId: seed.partnerId,
      name: seed.name,
      description: seed.description,
      defaultHarness: harness,
      modelTier: 'inherit',
      allowedTools,
      skills,
      mcpServers: [],
      runtimeEpochSha256: builtIn.snapshot.runtimeEpochSha256,
      updatedAt: new Date().toISOString(),
    });
  }

  private toExecuteResult(conversation: ConversationRecord, rec: SessionImportRecord): ExecuteImportResult {
    return {
      conversation,
      partnerId: rec.partnerId,
      harness: rec.harness,
      useDefaultAgent: rec.useDefaultAgent,
      detectedAgent: rec.detectedAgent,
      model: rec.model,
      importedMessageCount: rec.importedMessageCount,
      importedToolCallCount: rec.importedToolCallCount,
      pendingImportHandoff: rec.pendingImportHandoff,
    };
  }
}
