/**
 * Purpose: HTTP REST route builders for Track T12 Conversation Queue controls, Dual-Option Rewind, and Conversation Fork.
 * Context: Mounts /api/conversations/:id/queue*, /api/conversations/:id/rewind*, and /api/conversations/:id/fork on daemon-http-server.ts.
 * Exports/Usage: Export buildHistoryAndQueueRoutes from './history-and-queue-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, ../db/turn-snapshot-store.ts, and ../orchestrator/*.
 */
import { z } from 'zod';
import {
  ForkConversationBodySchema,
  GroupWakeSteerBodySchema,
  MoveQueueMessageBodySchema,
  QueueEditLeaseBodySchema,
  QueueTargetBodySchema,
  RewindCommitBodySchema,
  RewindPreviewBodySchema,
  UpdateQueueMessageBodySchema,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { TurnSnapshotStore } from '../db/turn-snapshot-store.ts';
import { createCodedError } from '../orchestrator/conversation-history-projection.ts';
import { WorkspaceSnapshotService, type PreviewRestoreResult } from '../orchestrator/workspace-snapshot-service.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

type FacadeWithStore = DaemonServiceFacade & { readonly store?: DaemonSqliteStore };

const MessageRewindPreviewBodySchema = z.object({
  includeTarget: z.boolean().optional(),
  threadId: z.string().min(1).nullable().optional(),
});

const RewindGuardFlagsSchema = z.object({
  forceOverwriteUntracked: z.boolean().optional(),
  capturePreRestoreRef: z.boolean().optional(),
});

function parseQueryThreadId(query: URLSearchParams): string | null {
  const raw = query.get('threadId');
  return raw && raw.trim().length > 0 ? raw.trim() : null;
}

function getFacadeStore(facade: DaemonServiceFacade): DaemonSqliteStore | undefined {
  return (facade as FacadeWithStore).store;
}

function resolveTargetSnapshot(
  store: DaemonSqliteStore,
  conversationId: string,
  targetMessageId: string,
  input: { includeTarget: boolean; threadId?: string | null },
) {
  const conv = store.getConversation(conversationId);
  if (!conv) throw createCodedError(404, 'NOT_FOUND', `Conversation not found: ${conversationId}`);
  const target = store.getMessageById(targetMessageId);
  if (!target || target.conversationId !== conversationId) {
    throw createCodedError(404, 'NOT_FOUND', `Message not found in conversation ${conversationId}: ${targetMessageId}`);
  }
  if (input.threadId !== undefined && target.threadId !== (input.threadId ?? null)) {
    throw createCodedError(404, 'NOT_FOUND', `Message ${targetMessageId} does not belong to thread ${input.threadId ?? 'main'}.`);
  }
  const threadId = input.threadId !== undefined ? input.threadId : target.threadId;
  const snapshotStore = new TurnSnapshotStore(store.db);
  const snapshotService = new WorkspaceSnapshotService(snapshotStore);
  const snapshot = snapshotStore.findCutoffSnapshot(conversationId, threadId, target, input.includeTarget);
  return { conv, snapshot, snapshotService };
}

async function previewMessageRestoreGuard(
  facade: DaemonServiceFacade,
  conversationId: string,
  targetMessageId: string,
  input: { includeTarget: boolean; threadId?: string | null },
): Promise<PreviewRestoreResult> {
  const store = getFacadeStore(facade);
  if (!store) {
    const res = await facade.previewConversationRewind(conversationId, {
      targetMessageId,
      includeTarget: input.includeTarget,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    });
    return { ok: true, wouldRestore: res.affectedFiles.map((f) => f.path), conflicts: [], missingInRef: [] };
  }
  const { conv, snapshot, snapshotService } = resolveTargetSnapshot(store, conversationId, targetMessageId, input);
  if (!snapshot || !snapshot.isGit) return { ok: true, wouldRestore: [], conflicts: [], missingInRef: [] };
  return snapshotService.previewRestore(conv.cwd, snapshot);
}

async function runGuardedRestoreForCommit(
  snapshotService: WorkspaceSnapshotService,
  cwd: string,
  snapshot: ReturnType<TurnSnapshotStore['findCutoffSnapshot']>,
  conversationId: string,
  flags: { forceOverwriteUntracked?: boolean; capturePreRestoreRef?: boolean },
  commitData: Record<string, unknown>,
) {
  if (!snapshot || !snapshot.isGit) return commitData;
  const opts = {
    conversationId,
    ...(flags.forceOverwriteUntracked !== undefined ? { forceOverwriteUntracked: flags.forceOverwriteUntracked } : {}),
    ...(flags.capturePreRestoreRef !== undefined ? { capturePreRestoreRef: flags.capturePreRestoreRef } : {}),
  };
  const guarded = await snapshotService.restoreFromSnapshotGuarded(cwd, snapshot, opts);
  return {
    ...commitData,
    restoredFiles: guarded.restored,
    restoreOk: guarded.ok,
    failedFiles: guarded.failed,
    ...(guarded.conflicts ? { conflicts: guarded.conflicts } : {}),
    ...(guarded.preRestoreRef ? { preRestoreRef: guarded.preRestoreRef } : {}),
  };
}

async function handleGuardedRewindCommit(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  conversationId: string,
  rawBody: unknown,
) {
  const body = helpers.parseSchema(RewindCommitBodySchema, rawBody);
  const flags = helpers.parseSchema(RewindGuardFlagsSchema, rawBody);
  const hasFlags = flags.forceOverwriteUntracked !== undefined || flags.capturePreRestoreRef !== undefined;
  const store = getFacadeStore(facade);
  if (!body.restoreFiles || !hasFlags) return facade.commitConversationRewind(conversationId, body);
  if (!store) return facade.commitConversationRewind(conversationId, { ...body, ...flags } as typeof body);
  const { conv, snapshot, snapshotService } = resolveTargetSnapshot(store, conversationId, body.targetMessageId, {
    includeTarget: body.includeTarget ?? false,
    threadId: body.threadId,
  });
  const commitData = await facade.commitConversationRewind(conversationId, { ...body, restoreFiles: false });
  return runGuardedRestoreForCommit(snapshotService, conv.cwd, snapshot, conversationId, flags, commitData as unknown as Record<string, unknown>);
}

function buildQueueEditLeaseRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/conversations/:id/queue/:messageId/edit-lease', async ({ req, res }, params) => {
      const body = parseSchema(QueueEditLeaseBodySchema, await readJsonBody(req));
      const data = facade.acquireQueueEditLease?.(params.id, params.messageId, body) ?? { acquired: false, messageId: params.messageId };
      sendJson(res, 200, { ok: true, data });
    }),
    route('DELETE', '/api/conversations/:id/queue/:messageId/edit-lease', ({ res, url }, params) => {
      const recipientId = url.searchParams.get('recipientId')?.trim() ?? '';
      if (!recipientId) {
        throw Object.assign(new Error('Query parameter "recipientId" is required.'), { status: 400, code: 'BAD_REQUEST' });
      }
      const data = facade.releaseQueueEditLease?.(params.id, params.messageId, {
        recipientId,
        threadId: parseQueryThreadId(url.searchParams),
      }) ?? { released: false, messageId: params.messageId };
      sendJson(res, 200, { ok: true, data });
    }),
  ];
}

function buildQueueRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/conversations/:id/queue', ({ res, url }, params) => {
      const items = facade.listConversationQueue(params.id, parseQueryThreadId(url.searchParams));
      sendJson(res, 200, { ok: true, data: { items } });
    }),
    route('PATCH', '/api/conversations/:id/queue/:messageId', async ({ req, res }, params) => {
      const body = parseSchema(UpdateQueueMessageBodySchema, await readJsonBody(req));
      const data = facade.updateConversationQueueItem(params.id, params.messageId, body);
      sendJson(res, 200, { ok: true, data });
    }),
    route('DELETE', '/api/conversations/:id/queue/:messageId', ({ res, url }, params) => {
      const recipientId = url.searchParams.get('recipientId')?.trim() ?? '';
      if (!recipientId) {
        throw Object.assign(new Error('Query parameter "recipientId" is required.'), { status: 400, code: 'BAD_REQUEST' });
      }
      const data = facade.cancelConversationQueueItem(params.id, params.messageId, {
        recipientId,
        threadId: parseQueryThreadId(url.searchParams),
      });
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/queue/:messageId/promote', async ({ req, res }, params) => {
      const body = parseSchema(QueueTargetBodySchema, await readJsonBody(req));
      const data = await facade.promoteConversationQueueItem(params.id, params.messageId, body);
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/queue/:messageId/move', async ({ req, res }, params) => {
      const body = parseSchema(MoveQueueMessageBodySchema, await readJsonBody(req));
      const data = facade.moveConversationQueueItem(params.id, params.messageId, body);
      sendJson(res, 200, { ok: true, data });
    }),
    ...buildQueueEditLeaseRoutes(facade, helpers),
  ];
}

function buildRewindAndForkRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/conversations/:id/rewind/preview', async ({ req, res }, params) => {
      const body = parseSchema(RewindPreviewBodySchema, await readJsonBody(req));
      const data = await facade.previewConversationRewind(params.id, body);
      if (!data.canRestoreFiles || !getFacadeStore(facade)) {
        sendJson(res, 200, { ok: true, data });
        return;
      }
      const guard = await previewMessageRestoreGuard(facade, params.id, body.targetMessageId, {
        includeTarget: body.includeTarget ?? false,
        threadId: body.threadId,
      });
      sendJson(res, 200, {
        ok: true,
        data: { ...data, conflicts: guard.conflicts, wouldRestore: guard.wouldRestore, missingInRef: guard.missingInRef },
      });
    }),
    route('POST', '/api/conversations/:id/messages/:messageId/rewind-preview', async ({ req, res }, params) => {
      const body = parseSchema(MessageRewindPreviewBodySchema, await readJsonBody(req));
      const data = await previewMessageRestoreGuard(facade, params.id, params.messageId, {
        includeTarget: body.includeTarget ?? false,
        threadId: body.threadId,
      });
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/rewind', async ({ req, res }, params) => {
      const data = await handleGuardedRewindCommit(facade, helpers, params.id, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/fork', async ({ req, res }, params) => {
      const body = parseSchema(ForkConversationBodySchema, await readJsonBody(req));
      const data = await facade.forkConversation(params.id, body);
      sendJson(res, 201, { ok: true, data });
    }),
  ];
}

function buildGroupWakeRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/conversations/:id/group-wake', ({ res, url }, params) => {
      const threadId = parseQueryThreadId(url.searchParams);
      const wakes = facade.listGroupWakes(params.id, threadId);
      sendJson(res, 200, { ok: true, data: { conversationId: params.id, threadId, wakes } });
    }),
    route('DELETE', '/api/conversations/:id/group-wake/:partnerId', ({ res, url }, params) => {
      const data = facade.cancelGroupWake(params.id, params.partnerId, parseQueryThreadId(url.searchParams));
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/group-wake/:partnerId/steer', async ({ req, res, url }, params) => {
      const body = parseSchema(GroupWakeSteerBodySchema, await readJsonBody(req));
      const threadId = body.threadId !== undefined ? body.threadId : parseQueryThreadId(url.searchParams);
      const data = await facade.steerGroupWake(params.id, params.partnerId, threadId);
      sendJson(res, 200, { ok: true, data });
    }),
  ];
}

export function buildHistoryAndQueueRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  return [
    ...buildQueueRoutes(facade, helpers),
    ...buildRewindAndForkRoutes(facade, helpers),
    ...buildGroupWakeRoutes(facade, helpers),
  ];
}
