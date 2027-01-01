/**
 * Purpose: Implements the afterSeq-capable Server-Sent Events (SSE) stream hub for @multiagent/daemon-server.
 * Context: Streams coalesced live and replayed DaemonStreamEnvelope events plus initial bounded snapshots to Web UI clients.
 * Exports/Usage: Import createSseHub and handleSseStreamRequest from './sse-hub.ts' or './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./sse-delta-coalescer.ts, and DaemonServiceFacade from '../contracts.ts'.
 */
import type { IncomingMessage, IncomingHttpHeaders, ServerResponse } from 'node:http';
import { toSlimManagedHarnessRun, type ActivePartnerTurnSnapshot, type DaemonServiceFacade, type DaemonStreamEnvelope, type ListManagedHarnessesOptions, type ManagedHarnessRunRecord } from '../contracts.ts';
import {
  createSseDeltaCoalescer,
  DEFAULT_DELTA_COALESCE_MS,
  DEFAULT_MAX_TOOL_OUTPUT_PREVIEW_CHARS,
  guardActiveTurnsPreview,
} from './sse-delta-coalescer.ts';

export interface SseStreamOptions {
  keepaliveMs?: number;
  deltaCoalesceMs?: number;
  maxToolOutputPreviewChars?: number;
}

export interface SseHub {
  handleStreamRequest(
    req: IncomingMessage,
    res: ServerResponse,
    facade: DaemonServiceFacade,
    query: URLSearchParams,
  ): void;
  closeAllClients(): void;
  getActiveClientCount(): number;
}

function parseNonNegativeSeq(raw: string | string[] | undefined | null): number | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function resolveAfterSeq(query: URLSearchParams, headers: IncomingHttpHeaders): number | undefined {
  if (query.has('afterSeq')) {
    const fromQuery = parseNonNegativeSeq(query.get('afterSeq'));
    if (fromQuery !== undefined) return fromQuery;
  }
  return parseNonNegativeSeq(headers['last-event-id']);
}

function formatSseEnvelope(envelope: DaemonStreamEnvelope): string {
  return `id: ${envelope.seq}\nevent: ${envelope.payload.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

function writeSseHeaders(res: ServerResponse): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(': connected\n\n');
}

function startKeepaliveTimer(
  res: ServerResponse,
  keepaliveMs: number,
  isClosed: () => boolean,
): ReturnType<typeof setInterval> | undefined {
  if (keepaliveMs <= 0) return undefined;
  const timer = setInterval(() => {
    if (isClosed() || res.writableEnded || res.destroyed) return;
    res.write(`: ping\n\nevent: heartbeat\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
  }, keepaliveMs);
  timer.unref();
  return timer;
}

export interface ActiveTurnsSnapshotState {
  readonly turns: ActivePartnerTurnSnapshot[];
  readonly snapshotSeq?: number;
  readonly coveredTurnIds: Set<string>;
}

export function resolveActiveTurnsSnapshot(
  facade: Pick<DaemonServiceFacade, 'listActiveTurns'> & Partial<Pick<DaemonServiceFacade, 'getHealth'>>,
  conversationId?: string,
): ActiveTurnsSnapshotState {
  if (typeof facade.listActiveTurns !== 'function') {
    return { turns: [], coveredTurnIds: new Set() };
  }
  const rawTurns = facade.listActiveTurns(conversationId);
  let snapshotSeq: number | undefined;
  for (const turn of rawTurns) {
    if (typeof turn.snapshotSeq === 'number' && Number.isFinite(turn.snapshotSeq)) {
      snapshotSeq = snapshotSeq === undefined ? turn.snapshotSeq : Math.max(snapshotSeq, turn.snapshotSeq);
    }
  }
  if (snapshotSeq === undefined && typeof facade.getHealth === 'function') {
    const latestSeq = facade.getHealth()?.latestSeq;
    if (typeof latestSeq === 'number' && Number.isFinite(latestSeq)) snapshotSeq = latestSeq;
  }
  const turns = snapshotSeq !== undefined
    ? rawTurns.map((turn) => (turn.snapshotSeq === undefined ? { ...turn, snapshotSeq } : turn))
    : [...rawTurns];
  const coveredTurnIds = new Set<string>();
  for (const turn of turns) {
    if (turn.turnId) coveredTurnIds.add(turn.turnId);
  }
  return { turns, snapshotSeq, coveredTurnIds };
}

function shouldSkipReplayedTurnEvent(
  envelope: DaemonStreamEnvelope,
  snapshot: ActiveTurnsSnapshotState,
): boolean {
  if (snapshot.snapshotSeq === undefined || envelope.isReplay === false) return false;
  if (envelope.payload.type !== 'turn_event') return false;
  if (envelope.seq > snapshot.snapshotSeq) return false;
  return snapshot.coveredTurnIds.has(envelope.payload.event.turnId) || envelope.seq <= snapshot.snapshotSeq;
}

type FacadeWithSlimHarnesses = DaemonServiceFacade & {
  readonly managedHarnessManager?: {
    listManagedHarnessesSlim(conversationId?: string, options?: ListManagedHarnessesOptions): ManagedHarnessRunRecord[];
  };
};

function resolveInitialManagedHarnesses(facade: DaemonServiceFacade, conversationId?: string): ManagedHarnessRunRecord[] {
  if (conversationId) {
    const mgr = (facade as FacadeWithSlimHarnesses).managedHarnessManager;
    const raw = facade.listManagedHarnessesSlim
      ? facade.listManagedHarnessesSlim(conversationId, { limit: 80 })
      : mgr
        ? mgr.listManagedHarnessesSlim(conversationId, { limit: 80 })
        : facade.listManagedHarnesses(conversationId).slice(0, 80);
    return raw.map((r) => toSlimManagedHarnessRun(r));
  }
  const running = typeof facade.listRunningManagedHarnesses === 'function'
    ? facade.listRunningManagedHarnesses()
    : facade.listManagedHarnesses(undefined).filter((r) => r.status === 'running');
  return running.slice(0, 100).map((r) => toSlimManagedHarnessRun(r));
}

function writeInitialSnapshots(
  res: ServerResponse,
  facade: DaemonServiceFacade,
  conversationId: string | undefined,
  maxToolOutputPreviewChars: number,
): ActiveTurnsSnapshotState {
  const pendingTickets = facade.listPendingPermissions(conversationId);
  res.write(`event: pending_permissions\ndata: ${JSON.stringify({ tickets: pendingTickets })}\n\n`);
  let snapshot: ActiveTurnsSnapshotState = { turns: [], coveredTurnIds: new Set() };
  if (typeof facade.listActiveTurns === 'function') {
    snapshot = resolveActiveTurnsSnapshot(facade, conversationId);
    const activeTurns = guardActiveTurnsPreview(snapshot.turns, maxToolOutputPreviewChars);
    const payload = snapshot.snapshotSeq !== undefined
      ? { turns: activeTurns, snapshotSeq: snapshot.snapshotSeq }
      : { turns: activeTurns };
    res.write(`event: active_turns\ndata: ${JSON.stringify(payload)}\n\n`);
  }
  if (typeof facade.listManagedHarnesses === 'function') {
    const runs = resolveInitialManagedHarnesses(facade, conversationId);
    res.write(`event: managed_harnesses\ndata: ${JSON.stringify({ runs })}\n\n`);
  }
  return snapshot;
}

function createResponseCoalescer(
  res: ServerResponse,
  options: Required<SseStreamOptions>,
  isClosed: () => boolean,
) {
  return createSseDeltaCoalescer({
    coalesceMs: options.deltaCoalesceMs,
    maxToolOutputPreviewChars: options.maxToolOutputPreviewChars,
    onFlush: (envelopes) => {
      if (isClosed() || res.writableEnded || res.destroyed) return;
      let chunk = '';
      for (const env of envelopes) chunk += formatSseEnvelope(env);
      if (chunk.length > 0) res.write(chunk);
    },
  });
}

function attachSseClient(
  req: IncomingMessage,
  res: ServerResponse,
  facade: DaemonServiceFacade,
  query: URLSearchParams,
  options: Required<SseStreamOptions>,
  activeClosers: Set<() => void>,
): void {
  const afterSeq = resolveAfterSeq(query, req.headers);
  const rawConversationId = query.get('conversationId');
  const conversationId = rawConversationId && rawConversationId.length > 0 ? rawConversationId : undefined;
  writeSseHeaders(res);
  const initialSnapshot = writeInitialSnapshots(res, facade, conversationId, options.maxToolOutputPreviewChars);

  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const coalescer = createResponseCoalescer(res, options, () => closed);

  const closeClient = (endResponse: boolean): void => {
    if (closed) return;
    closed = true;
    coalescer.dispose();
    if (timer !== undefined) clearInterval(timer);
    activeClosers.delete(forceClose);
    unsubscribe();
    if (endResponse && !res.writableEnded && !res.destroyed) res.end();
  };
  const forceClose = (): void => closeClient(true);
  const unsubscribe = facade.subscribeStream((envelope) => {
    if (!shouldSkipReplayedTurnEvent(envelope, initialSnapshot)) coalescer.enqueue(envelope);
  }, { afterSeq, conversationId });

  activeClosers.add(forceClose);
  timer = startKeepaliveTimer(res, options.keepaliveMs, () => closed);
  req.on('close', () => closeClient(false));
  res.on('close', () => closeClient(false));
  res.on('error', () => closeClient(false));
}

function normalizeSseOptions(options?: SseStreamOptions): Required<SseStreamOptions> {
  return {
    keepaliveMs: options?.keepaliveMs ?? 15_000,
    deltaCoalesceMs: options?.deltaCoalesceMs ?? DEFAULT_DELTA_COALESCE_MS,
    maxToolOutputPreviewChars: options?.maxToolOutputPreviewChars ?? DEFAULT_MAX_TOOL_OUTPUT_PREVIEW_CHARS,
  };
}

export function handleSseStreamRequest(
  req: IncomingMessage,
  res: ServerResponse,
  facade: DaemonServiceFacade,
  query: URLSearchParams,
  options?: SseStreamOptions,
): void {
  attachSseClient(req, res, facade, query, normalizeSseOptions(options), new Set());
}

export function createSseHub(options?: SseStreamOptions): SseHub {
  const resolved = normalizeSseOptions(options);
  const activeClosers = new Set<() => void>();

  return {
    handleStreamRequest(req, res, facade, query) {
      attachSseClient(req, res, facade, query, resolved, activeClosers);
    },
    closeAllClients() {
      for (const close of Array.from(activeClosers)) close();
    },
    getActiveClientCount() {
      return activeClosers.size;
    },
  };
}
