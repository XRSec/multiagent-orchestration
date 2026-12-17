/**
 * Purpose: REST client and authenticated binary/JSON WebSocket transport for @multiagent/daemon-server terminal endpoints.
 * Context: Reuses daemonClient/remoteServerTransport auth patterns and manages wsTicket issuance + exponential reconnect.
 * Exports/Usage: Export REST helpers, frame codecs, buildTerminalWsUrl, and connectTerminalSocket.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../types/terminal.ts, ./daemonClient.ts, ./remoteServerTransport.ts.
 */
import { i18n } from '../i18n/index.ts';
import { getActiveServerAuthHeader } from '../store/serverProfilesStore.ts';
import {
  MAX_INPUT_CHUNK_BYTES, TERMINAL_BINARY_FRAME_DATA, TERMINAL_BINARY_FRAME_REPLAY,
  type CreateTerminalInput, type TerminalClientControlMessage, type TerminalConnectionState, type TerminalProgressState,
  type TerminalServerControlMessage, type TerminalSessionInfo, type TerminalShellsResponse, type TerminalWsTicketResponse,
} from '../types/terminal.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { fetchWithTimeout } from './fetchWithTimeout.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export interface TerminalClientOptions { readonly fetch?: typeof globalThis.fetch; }

export interface TerminalSocketHandlers {
  readonly onReady?: (msg: Extract<TerminalServerControlMessage, { type: 'ready' }>) => void;
  readonly onData?: (text: string) => void; readonly onReplay?: (text: string) => void;
  readonly onExit?: (msg: Extract<TerminalServerControlMessage, { type: 'exit' }>) => void;
  readonly onTitle?: (title: string) => void; readonly onCwd?: (cwd: string) => void;
  readonly onProgress?: (progress: TerminalProgressState) => void;
  readonly onOverflowResync?: (replayBytes: number) => void;
  readonly onError?: (code: string, message: string) => void; readonly onStateChange?: (state: TerminalConnectionState) => void;
}

export interface ConnectTerminalSocketOptions {
  readonly baseUrl: string; readonly terminalId: string; readonly cols: number; readonly rows: number;
  readonly fetchImpl?: typeof globalThis.fetch; readonly WebSocketImpl?: typeof WebSocket;
  readonly authHeader?: string | null; readonly maxReconnectAttempts?: number;
  readonly handlers: TerminalSocketHandlers;
}

export interface TerminalSocketConnection {
  sendInput(data: string | Uint8Array): void; sendResize(cols: number, rows: number): void;
  sendClaimSize(cols: number, rows: number): void; sendPing(ts?: number): void;
  close(): void; getState(): TerminalConnectionState;
}

const textEncoder = new TextEncoder(), textDecoder = new TextDecoder();

function buildTerminalHeaders(init: RequestInit | undefined, normalizedBaseUrl: string): Headers {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  if (method === 'POST' || method === 'DELETE') {
    if (!headers.has('X-MBot-Caller-Kind')) headers.set('X-MBot-Caller-Kind', HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
    if (!headers.has('X-MBot-Caller-Id')) headers.set('X-MBot-Caller-Id', HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  }
  if (init?.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return applyActiveServerAuthHeader(headers, normalizedBaseUrl);
}

function parseTerminalEnvelope<T>(raw: string, status: number, path: string): T {
  type EnvelopeShape = { ok?: boolean; data?: T; error?: { code?: string; message?: string } } | null;
  let parsed: EnvelopeShape = null;
  if (raw.trim()) {
    try { parsed = JSON.parse(raw) as EnvelopeShape; }
    catch { throw new DaemonApiError(status, 'INVALID_RESPONSE', `Malformed JSON response on ${path}`); }
  }
  if (parsed?.ok === true && parsed.data !== undefined) return parsed.data;
  const code = parsed?.error?.code ?? 'TERMINAL_API_ERROR';
  const msg = parsed?.error?.message ?? `HTTP ${status} on ${path}`;
  throw new DaemonApiError(status, code, msg);
}

async function requestTerminalJson<T>(baseUrl: string, path: string, init?: RequestInit & { timeoutMs?: number }, fetchImpl?: typeof globalThis.fetch): Promise<T> {
  const normalized = normalizeBaseUrl(baseUrl);
  const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const headers = buildTerminalHeaders(init, normalized);
  const response = await fetchWithTimeout(fetchFn, `${normalized}${path}`, { ...init, credentials: 'include', headers });
  return parseTerminalEnvelope<T>(await response.text(), response.status, path);
}

export const fetchTerminalShells = (baseUrl: string, o?: TerminalClientOptions) =>
  requestTerminalJson<TerminalShellsResponse>(baseUrl, '/api/terminals/shells', { method: 'GET' }, o?.fetch);
export const listTerminals = (baseUrl: string, convId?: string, o?: TerminalClientOptions) =>
  requestTerminalJson<TerminalSessionInfo[]>(baseUrl, convId ? `/api/terminals?conversationId=${encodeURIComponent(convId)}` : '/api/terminals', { method: 'GET' }, o?.fetch);
export const createTerminal = (baseUrl: string, input: CreateTerminalInput, o?: TerminalClientOptions) =>
  requestTerminalJson<TerminalSessionInfo>(baseUrl, '/api/terminals', { method: 'POST', body: JSON.stringify(input) }, o?.fetch);
export const restartTerminal = (baseUrl: string, id: string, o?: TerminalClientOptions) =>
  requestTerminalJson<TerminalSessionInfo>(baseUrl, `/api/terminals/${encodeURIComponent(id)}/restart`, { method: 'POST', body: '{}' }, o?.fetch);
export const deleteTerminal = (baseUrl: string, id: string, o?: TerminalClientOptions) =>
  requestTerminalJson<{ deleted: boolean; id: string }>(baseUrl, `/api/terminals/${encodeURIComponent(id)}`, { method: 'DELETE' }, o?.fetch);
export const requestTerminalWsTicket = (baseUrl: string, o?: TerminalClientOptions) =>
  requestTerminalJson<TerminalWsTicketResponse>(baseUrl, '/api/terminals/ws-ticket', { method: 'POST', body: '{}' }, o?.fetch);

export function encodeTerminalInputFrames(data: string | Uint8Array): Uint8Array[] {
  const rawBytes = typeof data === 'string' ? textEncoder.encode(data) : data;
  if (rawBytes.byteLength === 0) return [];
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < rawBytes.byteLength; offset += MAX_INPUT_CHUNK_BYTES) {
    const slice = rawBytes.subarray(offset, offset + MAX_INPUT_CHUNK_BYTES);
    const frame = new Uint8Array(slice.byteLength + 1);
    frame[0] = TERMINAL_BINARY_FRAME_DATA;
    frame.set(slice, 1);
    frames.push(frame);
  }
  return frames;
}

export function decodeTerminalBinaryFrame(
  payload: ArrayBuffer | Uint8Array, decoder: TextDecoder = textDecoder, stream = false,
): { kind: 'data' | 'replay'; text: string } | null {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (bytes.byteLength === 0) return null;
  const kindByte = bytes[0];
  if (kindByte !== TERMINAL_BINARY_FRAME_DATA && kindByte !== TERMINAL_BINARY_FRAME_REPLAY) return null;
  const text = decoder.decode(bytes.subarray(1), stream ? { stream: true } : undefined);
  return { kind: kindByte === TERMINAL_BINARY_FRAME_REPLAY ? 'replay' : 'data', text };
}

export function isLoopbackHttpUrl(baseUrl: string): boolean {
  const origin = normalizeBaseUrl(baseUrl) || (typeof window !== 'undefined' ? window.location.origin : '');
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch { return false; }
}

export function buildTerminalWsUrl(baseUrl: string, terminalId: string, cols: number, rows: number, wsTicket?: string | null): string {
  const origin = normalizeBaseUrl(baseUrl) || (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4310');
  const url = new URL(`/api/terminals/${encodeURIComponent(terminalId)}/ws`, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('cols', String(Math.round(cols)));
  url.searchParams.set('rows', String(Math.round(rows)));
  if (wsTicket) url.searchParams.set('wsTicket', wsTicket);
  return url.toString();
}

async function resolveOptionalWsTicket(baseUrl: string, authHeader: string | null, fetchImpl?: typeof globalThis.fetch): Promise<string | null> {
  const requireTicket = Boolean(authHeader?.trim()) || !isLoopbackHttpUrl(baseUrl);
  try { return (await requestTerminalWsTicket(baseUrl, { fetch: fetchImpl })).ticket; }
  catch (err) { if (requireTicket) throw err; return null; }
}

function dispatchControlJson(raw: string, handlers: TerminalSocketHandlers, markExited: () => void, resetDecoder: () => void): void {
  let msg: TerminalServerControlMessage;
  try { msg = JSON.parse(raw) as TerminalServerControlMessage; } catch { return; }
  if (msg.type === 'ready') { if (msg.status === 'exited') markExited(); handlers.onReady?.(msg); }
  else if (msg.type === 'exit') { markExited(); handlers.onExit?.(msg); }
  else if (msg.type === 'title') handlers.onTitle?.(msg.title);
  else if (msg.type === 'cwd') handlers.onCwd?.(msg.cwd);
  else if (msg.type === 'progress') handlers.onProgress?.(msg.progress);
  else if (msg.type === 'overflow_resync') { resetDecoder(); handlers.onOverflowResync?.(msg.replayBytes); }
  else if (msg.type === 'error') handlers.onError?.(msg.code, msg.message);
}

function handleSocketMessage(
  raw: unknown, handlers: TerminalSocketHandlers, markExited: () => void,
  streamCodec: { decode: (b: Uint8Array) => string | null; reset: () => void },
): void {
  if (typeof raw === 'string') { dispatchControlJson(raw, handlers, markExited, streamCodec.reset); return; }
  if (!(raw instanceof ArrayBuffer || raw instanceof Uint8Array)) return;
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes[0] === TERMINAL_BINARY_FRAME_REPLAY) {
    streamCodec.reset();
    const replay = decodeTerminalBinaryFrame(bytes, new TextDecoder('utf-8'), false);
    if (replay) handlers.onReplay?.(replay.text);
    return;
  }
  const text = streamCodec.decode(bytes);
  if (text) handlers.onData?.(text);
}

function reportSocketAuthOrRetry(err: unknown, handlers: TerminalSocketHandlers, setError: () => void, retryLater: () => void): void {
  const code = err instanceof DaemonApiError ? err.code : 'WS_CONNECT_FAILED';
  const msg = err instanceof Error ? err.message : i18n.t('workspace:api.terminalTicketFailed');
  handlers.onError?.(code, msg);
  if (err instanceof DaemonApiError && (err.status === 401 || err.status === 403)) setError();
  else retryLater();
}

export function connectTerminalSocket(options: ConnectTerminalSocketOptions): TerminalSocketConnection {
  const WsCtor = options.WebSocketImpl ?? globalThis.WebSocket;
  const maxAttempts = options.maxReconnectAttempts ?? 4;
  let state: TerminalConnectionState = 'connecting';
  let socket: WebSocket | null = null;
  let closed = false, exited = false, attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cols = options.cols, rows = options.rows, dataDecoder = new TextDecoder('utf-8');
  const streamCodec = {
    decode: (b: Uint8Array) => decodeTerminalBinaryFrame(b, dataDecoder, true)?.text ?? null,
    reset: () => { dataDecoder = new TextDecoder('utf-8'); },
  };
  const setState = (next: TerminalConnectionState): void => { if (state !== next) { state = next; options.handlers.onStateChange?.(next); } };
  const sendJson = (msg: TerminalClientControlMessage): void => { if (socket?.readyState === 1) socket.send(JSON.stringify(msg)); };
  const retryLater = (): void => {
    if (closed || exited || attempt >= maxAttempts) { setState(exited ? 'closed' : 'error'); return; }
    setState('reconnecting');
    timer = setTimeout(() => { void openSocket(); }, Math.min(8_000, 600 * Math.pow(2, attempt++)));
  };
  const openSocket = async (): Promise<void> => {
    if (closed || exited) return;
    setState(attempt === 0 ? 'connecting' : 'reconnecting');
    try {
      const auth = options.authHeader ?? getActiveServerAuthHeader(options.baseUrl);
      const ticket = await resolveOptionalWsTicket(options.baseUrl, options.authHeader === null ? null : auth, options.fetchImpl);
      if (closed) return;
      const ws = new WsCtor(buildTerminalWsUrl(options.baseUrl, options.terminalId, cols, rows, ticket));
      ws.binaryType = 'arraybuffer'; socket = ws;
      ws.onopen = () => { attempt = 0; streamCodec.reset(); setState('connected'); sendJson({ type: 'claim_size', cols, rows }); };
      ws.onmessage = (ev) => handleSocketMessage(ev.data, options.handlers, () => { exited = true; }, streamCodec);
      ws.onerror = () => options.handlers.onError?.('WS_ERROR', i18n.t('workspace:api.terminalWsError'));
      ws.onclose = (ev) => { if (socket === ws) socket = null; if (closed || exited || ev.code === 1008) setState(ev.code === 1008 ? 'error' : 'closed'); else retryLater(); };
    } catch (err) { reportSocketAuthOrRetry(err, options.handlers, () => setState('error'), retryLater); }
  };
  void openSocket();
  return {
    sendInput(data) { if (socket?.readyState === 1) for (const frame of encodeTerminalInputFrames(data)) socket.send(frame); },
    sendResize(c, r) { cols = c; rows = r; sendJson({ type: 'resize', cols, rows }); },
    sendClaimSize(c, r) { cols = c; rows = r; sendJson({ type: 'claim_size', cols, rows }); },
    sendPing(ts) { sendJson({ type: 'ping', ...(ts !== undefined ? { ts } : {}) }); },
    close() { closed = true; if (timer !== null) clearTimeout(timer); socket?.close(); socket = null; setState('closed'); },
    getState() { return state; },
  };
}
