/**
 * Purpose: Authenticated WebSocket upgrade gateway and lifecycle attachment for integrated terminal PTY streams.
 * Context: Enforces Host, Origin, and cookie/Bearer/single-use wsTicket auth on upgrade and bridges binary I/O + backpressure resync.
 * Exports/Usage: Export createTerminalHttpAttachment, TerminalHttpAttachment, TerminalHttpAttachmentOptions, and PtyManager/PtySpawnFn types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ws, ../contracts-terminal.ts, ../terminal/pty-manager.ts.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { DaemonServiceFacade } from '../contracts.ts';
import {
  MAX_INPUT_CHUNK_BYTES, TERMINAL_BINARY_FRAME_DATA, TERMINAL_BINARY_FRAME_REPLAY,
  TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS,
  TERMINAL_WS_BACKPRESSURE_BYTES, TerminalClientControlMessageSchema, type TerminalServerControlMessage,
} from '../contracts-terminal.ts';
import { PtyManager, type PtySpawnFn, type TerminalSessionEvent } from '../terminal/pty-manager.ts';
import {
  collectEffectiveAllowedDomains, isAllowedRequestHost, isAllowedRequestOrigin,
  isDirectLoopbackRequest, resolveRemoteAccessSettings, validateRemoteRequestCredentials,
} from './remote-access-guard.ts';
import type { RemoteAuthSessionStore } from './remote-auth-store.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import { buildTerminalRoutes } from './terminal-routes.ts';

export type { PtyManager, PtySpawnFn };

const WS_TERMINAL_PATH = /^\/api\/terminals\/([^/]+)\/ws$/;
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::']);

export interface TerminalHttpAttachmentOptions {
  readonly facade: DaemonServiceFacade;
  readonly routeHelpers: HttpRouteHelpers;
  readonly authStore: RemoteAuthSessionStore;
  readonly bindHost: string;
  readonly stateDir?: string;
  readonly terminalPtySpawn?: PtySpawnFn;
  readonly terminalManager?: PtyManager;
  readonly wsBackpressureBytes?: number;
}

export interface TerminalHttpAttachment {
  readonly ptyManager: PtyManager;
  readonly routes: RouteDef[];
  attachUpgrade(httpServer: HttpServer): void;
  dispose(): void;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string, message: string): void {
  const body = JSON.stringify({ ok: false, error: { code: reason, message } });
  const response = `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
  try { socket.write(response); } finally { socket.destroy(); }
}

function sendControl(ws: WebSocket, msg: TerminalServerControlMessage): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(msg));
}

function sendBinaryFrame(ws: WebSocket, frameType: number, payload: Buffer): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const frame = Buffer.allocUnsafe(1 + payload.byteLength);
  frame[0] = frameType;
  payload.copy(frame, 1);
  ws.send(frame, { binary: true });
}

function rawDataToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function authorizeUpgradeRequest(
  req: IncomingMessage,
  url: URL,
  opts: TerminalHttpAttachmentOptions,
): { ok: true } | { ok: false; status: number; code: string; message: string } {
  const remoteAccess = resolveRemoteAccessSettings(opts.facade);
  const allowedDomains = collectEffectiveAllowedDomains(remoteAccess);
  const allowPrivateIps = WILDCARD_BIND_HOSTS.has(remoteAccess.bindHost) || WILDCARD_BIND_HOSTS.has(opts.bindHost);

  if (!isAllowedRequestHost(req, allowedDomains, { allowPrivateIps })) {
    return { ok: false, status: 403, code: 'FORBIDDEN_HOST', message: 'Forbidden Host header on WebSocket upgrade.' };
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !isAllowedRequestOrigin(origin, allowedDomains, remoteAccess.publicBaseUrl, { allowPrivateIps })) {
    return { ok: false, status: 403, code: 'FORBIDDEN_ORIGIN', message: 'Forbidden Origin header on WebSocket upgrade.' };
  }
  if (isDirectLoopbackRequest(req)) return { ok: true };
  if (remoteAccess.password.length === 0) {
    return { ok: false, status: 403, code: 'REMOTE_PASSWORD_NOT_SET', message: 'Remote access requires configuring a password first.' };
  }
  if (validateRemoteRequestCredentials(req, remoteAccess, opts.authStore).valid) return { ok: true };
  const wsTicket = url.searchParams.get('wsTicket') ?? undefined;
  if (opts.authStore.consumeWsTicket(wsTicket)) return { ok: true };
  return { ok: false, status: 401, code: 'AUTH_REQUIRED', message: 'Remote WebSocket authentication required.' };
}

function applyInitialQueryResize(ptyManager: PtyManager, terminalId: string, params: URLSearchParams): void {
  const rawCols = params.get('cols');
  const rawRows = params.get('rows');
  if (!rawCols || !rawRows) return;
  const cols = Number(rawCols);
  const rows = Number(rawRows);
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return;
  if (cols < TERMINAL_MIN_COLS || cols > TERMINAL_MAX_COLS || rows < TERMINAL_MIN_ROWS || rows > TERMINAL_MAX_ROWS) return;
  ptyManager.resize(terminalId, cols, rows);
}

function handleClientBinaryMessage(ws: WebSocket, raw: RawData, terminalId: string, ptyManager: PtyManager): void {
  const buf = rawDataToBuffer(raw);
  if (buf.byteLength < 1 || buf[0] !== TERMINAL_BINARY_FRAME_DATA) {
    sendControl(ws, { type: 'error', code: 'INVALID_BINARY_FRAME', message: 'Binary frame must start with 0x01 data tag.' });
    return;
  }
  const payload = buf.subarray(1);
  if (payload.byteLength > MAX_INPUT_CHUNK_BYTES) {
    sendControl(ws, { type: 'error', code: 'INPUT_TOO_LARGE', message: `Input chunk exceeds ${MAX_INPUT_CHUNK_BYTES} bytes.` });
    return;
  }
  try {
    ptyManager.write(terminalId, payload);
  } catch (err) {
    sendControl(ws, { type: 'error', code: 'WRITE_FAILED', message: err instanceof Error ? err.message : 'Write failed.' });
  }
}

function handleClientTextMessage(ws: WebSocket, raw: RawData, terminalId: string, ptyManager: PtyManager): void {
  let parsed: unknown;
  try { parsed = JSON.parse(rawDataToBuffer(raw).toString('utf8')) as unknown; }
  catch { sendControl(ws, { type: 'error', code: 'INVALID_JSON', message: 'Control message must be valid JSON.' }); return; }
  const result = TerminalClientControlMessageSchema.safeParse(parsed);
  if (!result.success) { sendControl(ws, { type: 'error', code: 'INVALID_CONTROL_MESSAGE', message: 'Invalid terminal control message.' }); return; }
  const msg = result.data;
  if (msg.type === 'ping') { sendControl(ws, { type: 'pong', ts: msg.ts }); return; }
  try { ptyManager.resize(terminalId, msg.cols, msg.rows); }
  catch (err) { sendControl(ws, { type: 'error', code: 'RESIZE_FAILED', message: err instanceof Error ? err.message : 'Resize failed.' }); }
}

function sendReadyAndReplay(ws: WebSocket, terminalId: string, ptyManager: PtyManager): boolean {
  const info = ptyManager.getSession(terminalId);
  if (!info) { ws.close(1008, 'Terminal session not found'); return false; }
  const replay = ptyManager.getReplayBuffer(terminalId);
  sendControl(ws, {
    type: 'ready', terminalId: info.id, pid: info.pid, shellId: info.shellId, cwd: info.cwd,
    cols: info.cols, rows: info.rows, status: info.status, exitCode: info.exitCode,
    exitSignal: info.exitSignal, replayBytes: replay.byteLength, useSafeRmShim: info.useSafeRmShim,
    ...(info.liveCwd ? { liveCwd: info.liveCwd } : {}),
    ...(info.progress ? { progress: info.progress } : {}),
  });
  if (replay.byteLength > 0) sendBinaryFrame(ws, TERMINAL_BINARY_FRAME_REPLAY, replay);
  return true;
}

function attachTerminalSocket(
  ws: WebSocket,
  terminalId: string,
  ptyManager: PtyManager,
  backpressureBytes: number,
): void {
  if (!sendReadyAndReplay(ws, terminalId, ptyManager)) return;
  let pausedByBackpressure = false;
  let resyncTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleResync = (): void => {
    if (resyncTimer) return;
    resyncTimer = setTimeout(() => {
      resyncTimer = undefined;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount >= Math.floor(backpressureBytes / 2)) { scheduleResync(); return; }
      pausedByBackpressure = false;
      const freshReplay = ptyManager.getReplayBuffer(terminalId);
      sendControl(ws, { type: 'overflow_resync', replayBytes: freshReplay.byteLength });
      if (freshReplay.byteLength > 0) sendBinaryFrame(ws, TERMINAL_BINARY_FRAME_REPLAY, freshReplay);
    }, 10);
    resyncTimer.unref();
  };

  const onSessionEvent = (event: TerminalSessionEvent): void => {
    if (event.type === 'data') {
      if (pausedByBackpressure) return;
      if (ws.bufferedAmount >= backpressureBytes) { pausedByBackpressure = true; scheduleResync(); return; }
      sendBinaryFrame(ws, TERMINAL_BINARY_FRAME_DATA, event.chunk);
      return;
    }
    if (event.type === 'exit') sendControl(ws, { type: 'exit', code: event.code, signal: event.signal, exitedAt: event.exitedAt });
    else if (event.type === 'title') sendControl(ws, { type: 'title', title: event.title });
    else if (event.type === 'cwd') sendControl(ws, { type: 'cwd', cwd: event.cwd });
    else if (event.type === 'progress') sendControl(ws, { type: 'progress', progress: event.progress });
    else if (event.type === 'restarted') sendReadyAndReplay(ws, terminalId, ptyManager);
    else if (event.type === 'error') sendControl(ws, { type: 'error', code: event.code, message: event.message });
  };

  const unsubscribe = ptyManager.subscribeSession(terminalId, onSessionEvent);
  ws.on('message', (raw, isBinary) => {
    if (isBinary) handleClientBinaryMessage(ws, raw, terminalId, ptyManager);
    else handleClientTextMessage(ws, raw, terminalId, ptyManager);
  });
  const cleanup = (): void => {
    unsubscribe();
    if (resyncTimer) { clearTimeout(resyncTimer); resyncTimer = undefined; }
  };
  ws.once('close', cleanup);
  ws.once('error', cleanup);
}

function subscribeConversationCleanup(facade: DaemonServiceFacade, ptyManager: PtyManager): (() => void) | undefined {
  try {
    if (typeof facade.subscribeStream !== 'function') return undefined;
    const unsub = facade.subscribeStream((env) => {
      if (env.payload.type === 'conversation_deleted') ptyManager.killByConversation(env.payload.conversationId);
      else if (env.payload.type === 'conversation_upserted' && env.payload.conversation.trashedAt !== null) {
        ptyManager.killByConversation(env.payload.conversation.id);
      }
    });
    return typeof unsub === 'function' ? unsub : undefined;
  } catch {
    return undefined;
  }
}

export function createTerminalHttpAttachment(options: TerminalHttpAttachmentOptions): TerminalHttpAttachment {
  const ptyManager = options.terminalManager ?? new PtyManager({ facade: options.facade, stateDir: options.stateDir, ptySpawn: options.terminalPtySpawn });
  const backpressureBytes = options.wsBackpressureBytes ?? TERMINAL_WS_BACKPRESSURE_BYTES;
  const wss = new WebSocketServer({ noServer: true });
  const routes = buildTerminalRoutes(ptyManager, options.routeHelpers, options.authStore);
  const unsubscribeStream = subscribeConversationCleanup(options.facade, ptyManager);

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/federation/ws') return;
    const match = WS_TERMINAL_PATH.exec(url.pathname);
    if (!match) { rejectUpgrade(socket, 404, 'NOT_FOUND', `WebSocket route not found: ${url.pathname}`); return; }
    let terminalId: string;
    try { terminalId = decodeURIComponent(match[1]); }
    catch { rejectUpgrade(socket, 400, 'BAD_REQUEST', 'Malformed terminal ID in WebSocket URL.'); return; }

    const auth = authorizeUpgradeRequest(req, url, options);
    if (!auth.ok) { rejectUpgrade(socket, auth.status, auth.code, auth.message); return; }
    if (!ptyManager.getSession(terminalId)) { rejectUpgrade(socket, 404, 'NOT_FOUND', `Terminal session not found: ${terminalId}`); return; }

    applyInitialQueryResize(ptyManager, terminalId, url.searchParams);
    wss.handleUpgrade(req, socket, head, (ws) => attachTerminalSocket(ws, terminalId, ptyManager, backpressureBytes));
  };

  let attachedServer: HttpServer | undefined;
  return {
    ptyManager,
    routes,
    attachUpgrade(httpServer) {
      attachedServer = httpServer;
      httpServer.on('upgrade', handleUpgrade);
    },
    dispose() {
      unsubscribeStream?.();
      if (attachedServer) {
        attachedServer.off('upgrade', handleUpgrade);
        attachedServer = undefined;
      }
      for (const client of wss.clients) { try { client.terminate(); } catch { /* ignore */ } }
      wss.close();
      ptyManager.disposeAll();
    },
  };
}
