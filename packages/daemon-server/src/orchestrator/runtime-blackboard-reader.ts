/**
 * Purpose: Bridge GroupBlackboardStore into codemode BlackboardReader with archived search and raw message hydration.
 * Context: Keeps runtime-mcp-host.ts under size budget while letting board_search query history and board_raw return verbatim message content.
 * Exports/Usage: Export createBlackboardReader, RuntimeBoardScope, and WorkflowBlackboardRef.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard, and ../contracts-workflow.ts.
 */
import type { BlackboardEntry, BlackboardReader } from '@multiagent/agent-bridge';
import {
  GroupAffairsStore,
  buildProjectedEntry,
  compactAndLearn,
  projectBlackboardPayload,
  type ExtendedBlackboardEntryRecord,
  type GroupBlackboardStore,
} from '../blackboard/index.ts';
import type { AffairPatch, BlackboardEntryRecord } from '../blackboard/types.ts';
import type { BlackboardProjectionPreset } from '../blackboard/workflow-types.ts';
import type { DaemonWorkflowBlackboardFacade } from '../contracts-workflow.ts';

export type RuntimeBoardScope = { readonly conversationId: string; readonly threadId?: string | null };
export type WorkflowBlackboardRef =
  | DaemonWorkflowBlackboardFacade
  | (() => DaemonWorkflowBlackboardFacade | undefined);

const boardThread = (scope: RuntimeBoardScope | undefined, id?: string): string | null | undefined =>
  scope && scope.conversationId === id ? scope.threadId : null;

function resolveFacadeRef(ref?: WorkflowBlackboardRef): DaemonWorkflowBlackboardFacade | undefined {
  return typeof ref === 'function' ? ref() : ref;
}

function assignRichFields(entry: BlackboardEntry, r: ExtendedBlackboardEntryRecord): void {
  if (r.rawMessageId) entry.rawMessageId = r.rawMessageId;
  if (r.topic) entry.topic = r.topic;
  if (r.affairId) entry.affairId = r.affairId;
  if (r.subIndex && r.subIndex > 0) entry.subIndex = r.subIndex;
  if (r.fact) entry.fact = r.fact;
  if (r.inferredIntent) entry.inferredIntent = r.inferredIntent;
  if (r.touchedFiles.length > 0) entry.touchedFiles = [...r.touchedFiles];
  if (r.payload) entry.payload = r.payload as unknown as Record<string, unknown>;
}

function toBridgeEntry(r: BlackboardEntryRecord | ExtendedBlackboardEntryRecord, rawContent?: string): BlackboardEntry {
  const entry: BlackboardEntry = {
    seq: r.entrySeq,
    authorId: r.actorId,
    kind: 'turn',
    summary: r.summary,
    archived: r.archived,
    createdAt: r.createdAt,
  };
  if (rawContent !== undefined) entry.content = rawContent;
  assignRichFields(entry, r as ExtendedBlackboardEntryRecord);
  return entry;
}

function resolveRawBridgeEntry(
  store: GroupBlackboardStore,
  scope: RuntimeBoardScope | undefined,
  input: { conversationId: string; entrySeq?: number; rawMessageId?: string },
): BlackboardEntry | null {
  const threadId = boardThread(scope, input.conversationId);
  const lookupKey = typeof input.entrySeq === 'number' ? `E-${input.entrySeq}` : input.rawMessageId?.trim() ?? '';
  if (!lookupKey) return null;
  const found = store.getRawEntry(input.conversationId, lookupKey, threadId);
  if (found) {
    const rawMsg = found.rawMessageId ? store.getRawMessageById(input.conversationId, found.rawMessageId, threadId) : undefined;
    const rawContent = rawMsg?.content ?? found.fact ?? found.summary;
    return toBridgeEntry(found, rawContent);
  }
  if (!input.rawMessageId) return null;
  const directMsg = store.getRawMessageById(input.conversationId, input.rawMessageId, threadId);
  if (!directMsg) return null;
  return {
    seq: 0,
    authorId: directMsg.senderId || directMsg.senderKind,
    kind: directMsg.senderKind,
    summary: directMsg.content.slice(0, 200),
    content: directMsg.content,
    rawMessageId: directMsg.id,
    archived: false,
    createdAt: directMsg.createdAt,
  };
}

function readFilteredFallback(
  store: GroupBlackboardStore,
  scope: RuntimeBoardScope | undefined,
  input: {
    conversationId?: string;
    cwd?: string;
    fields?: readonly string[];
    excludeFields?: readonly string[];
    preset?: BlackboardProjectionPreset;
    entryLimit?: number;
    defaultConversationId: string;
  },
): Record<string, unknown> {
  const convId = input.conversationId?.trim() || input.defaultConversationId;
  const limit = input.entryLimit && input.entryLimit > 0 ? Math.min(input.entryLimit, 200) : 20;
  const entries = store
    .listEntries(convId, { threadId: boardThread(scope, convId), archived: false, limit, order: 'desc' })
    .reverse()
    .map((e) => buildProjectedEntry(e));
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
  workflowBlackboardRef?: WorkflowBlackboardRef,
  scope?: RuntimeBoardScope,
): Pick<BlackboardReader, 'readFiltered' | 'patchAffairs' | 'page' | 'search' | 'raw'> {
  return {
    async readFiltered(input) {
      const wb = resolveFacadeRef(workflowBlackboardRef);
      if (wb) {
        const hasTarget = Boolean(input.conversationId?.trim() || input.cwd?.trim());
        const targetConvId = hasTarget ? input.conversationId : input.defaultConversationId;
        return wb.readBlackboardFiltered({
          conversationId: targetConvId,
          threadId: boardThread(scope, targetConvId),
          cwd: input.cwd,
          fields: input.fields,
          excludeFields: input.excludeFields,
          preset: input.preset,
          entryLimit: input.entryLimit,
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
      const res = store.pageEntries(input.conversationId, {
        threadId: boardThread(scope, input.conversationId),
        cursor: input.beforeSeq,
        limit: input.limit,
        includeArchived: input.includeArchived,
      });
      return { entries: res.entries.map((entry) => toBridgeEntry(entry)), ...(res.nextCursor !== null ? { nextBeforeSeq: res.nextCursor } : {}) };
    },
    async search(input) {
      const res = store.searchBlackboard(input.query, {
        threadId: boardThread(scope, input.conversationId),
        conversationId: input.conversationId,
        limit: input.limit,
        includeArchived: input.includeArchived ?? true,
      });
      return { entries: res.entries.map((entry) => toBridgeEntry(entry)) };
    },
    async raw(input) {
      return resolveRawBridgeEntry(store, scope, input);
    },
  };
}

function buildBlackboardDigestMethods(
  store: GroupBlackboardStore,
  scope?: RuntimeBoardScope,
): Pick<BlackboardReader, 'listDigests' | 'applyDigestPatches' | 'compactAndLearn' | 'peerActivity'> {
  return {
    listDigests: async (input) => ({ digests: store.listDigests(input) }),
    applyDigestPatches: async (input) => ({ digests: store.applyDigestPatches(input.conversationId, input.patches) }),
    compactAndLearn: async (input) =>
      compactAndLearn({ conversationId: input.conversationId, threadId: boardThread(scope, input.conversationId), store, force: input.force }),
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

export function createBlackboardReader(
  store: GroupBlackboardStore,
  workflowBlackboardRef?: WorkflowBlackboardRef,
  scope?: RuntimeBoardScope,
): BlackboardReader {
  return {
    ...buildBlackboardReadMethods(store, workflowBlackboardRef, scope),
    ...buildBlackboardDigestMethods(store, scope),
  };
}
