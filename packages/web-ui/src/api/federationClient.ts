/**
 * Purpose: Typed HTTP REST client for /api/federation/* daemon routes (node identity, invites, join, peers, mount, trust policy).
 * Context: Unwraps { ok: true, data } envelopes and maps HTTP/API errors to DaemonApiError without touching daemonClient.ts.
 * Exports/Usage: Export federation DTO types, FederationClientOptions, resolveJoinedConversationId, and all federation API functions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ./fetchWithTimeout.ts, ./remoteServerTransport.ts.
 */
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { fetchWithTimeout } from './fetchWithTimeout.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export type CrossNodePolicy = 'downgrade_to_ask' | 'read_only_only' | 'trust_peer';
export type FederationRole = 'host' | 'peer';
export type PeerConnectionState = 'disconnected' | 'connecting' | 'connected' | 'kicked';

export interface FederationNodeIdentity {
  readonly nodeId: string;
  readonly displayName: string;
  readonly nodeAlias: string;
  readonly publicKeyPem: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpdateFederationIdentityInput {
  readonly displayName?: string;
  readonly nodeAlias?: string;
}

export interface FederationPeerSummary {
  readonly peerNodeId: string;
  readonly displayName: string;
  readonly nodeAlias: string;
  readonly publicKeyPem?: string;
  readonly crossNodePolicy: CrossNodePolicy;
  readonly status: 'active' | 'kicked';
  readonly online?: boolean;
  readonly joinedAt: string;
  readonly lastSeenAt: string;
}

export interface FederationMountedAgentSummary {
  readonly roomId: string;
  readonly ownerNodeId: string;
  readonly ownerNodeAlias?: string;
  readonly ownerDisplayName?: string;
  readonly partnerId: string;
  readonly partnerName: string;
  readonly description?: string;
  readonly avatar?: string | null;
  readonly avatarColor?: string | null;
  readonly online?: boolean;
  readonly mountedAt: string;
}

export interface FederatedRoomRecord {
  readonly roomId: string;
  readonly conversationId: string;
  readonly role: FederationRole;
  readonly hostNodeId: string;
  readonly hostBaseUrl: string | null;
  readonly hostPublicKeyPem: string;
  readonly hostDisplayName: string;
  readonly hostNodeAlias: string;
  readonly roomTitle: string;
  readonly trustPolicy: CrossNodePolicy;
  readonly lastSyncedSeq: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PeerConnectionStatus {
  readonly roomId: string;
  readonly conversationId: string;
  readonly hostUrl: string;
  readonly hostNodeId: string;
  readonly state: PeerConnectionState;
  readonly lastSyncedSeq: number;
  readonly mountedPartnerIds: readonly string[];
  readonly lastError: string | null;
  readonly peers: readonly FederationPeerSummary[];
  readonly mountedAgents: readonly FederationMountedAgentSummary[];
}

export interface FederationRoomState {
  readonly federated: boolean;
  readonly room: FederatedRoomRecord | null;
  readonly peers: readonly FederationPeerSummary[];
  readonly mountedAgents: readonly FederationMountedAgentSummary[];
  readonly connectionStatus: PeerConnectionStatus | null;
}

export interface FederationInviteRecord {
  readonly inviteId: string;
  readonly roomId: string;
  readonly conversationId: string;
  readonly label: string | null;
  readonly maxUses: number;
  readonly usedCount: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface CreateFederationInviteInput {
  readonly conversationId: string;
  readonly label?: string;
  readonly maxUses?: number;
  readonly ttlMs?: number;
  readonly hostUrl?: string;
}

export interface CreateFederationInviteResult {
  readonly invite: FederationInviteRecord;
  readonly inviteToken: string;
  readonly inviteUrl: string;
  readonly room: FederatedRoomRecord;
}

export interface JoinFederationRoomInput {
  readonly inviteToken?: string;
  readonly inviteUrl?: string;
  readonly invite?: string;
  readonly mountPartnerIds?: readonly string[];
  readonly trustPolicy?: CrossNodePolicy;
  readonly cwd?: string;
}

export interface JoinFederationRoomResult {
  readonly room?: FederatedRoomRecord;
  readonly status?: PeerConnectionStatus;
  readonly conversationId?: string;
  readonly roomId?: string;
  readonly role?: FederationRole;
  readonly hostNodeId?: string;
  readonly hostDisplayName?: string;
  readonly hostUrl?: string;
  readonly connected?: boolean;
}

export interface FederationClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

type ApiEnvelope<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error?: { readonly code?: string; readonly message?: string } };

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function resolveJoinedConversationId(result: JoinFederationRoomResult): string {
  return result.conversationId ?? result.room?.conversationId ?? result.status?.conversationId ?? '';
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

function buildFederationHeaders(method: string, baseUrl: string, hasBody: boolean): Headers {
  const headers = new Headers();
  if (MUTATION_METHODS.has(method)) {
    headers.set('X-MBot-Caller-Kind', HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
    headers.set('X-MBot-Caller-Id', HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  }
  if (hasBody) headers.set('Content-Type', 'application/json');
  return applyActiveServerAuthHeader(headers, baseUrl);
}

function unwrapFederationEnvelope<T>(response: Response, parsed: ApiEnvelope<T> | null, path: string): T {
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    if (parsed.ok) return parsed.data;
    const code = parsed.error?.code ?? 'DAEMON_ERROR';
    const message = parsed.error?.message ?? `Request failed (${response.status})`;
    throw new DaemonApiError(response.status, code, message);
  }
  if (!response.ok) throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${path}`);
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${path}`);
}

async function federationRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  options: FederationClientOptions = {},
): Promise<T> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const headers = buildFederationHeaders(method, baseUrl, body !== undefined);
  const response = await fetchWithTimeout(fetchFn, `${baseUrl}${path}`, {
    method,
    credentials: 'include',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const parsed = (await parseJsonSafe(response)) as ApiEnvelope<T> | null;
  return unwrapFederationEnvelope(response, parsed, path);
}

export function getFederationIdentity(options?: FederationClientOptions): Promise<FederationNodeIdentity> {
  return federationRequest<FederationNodeIdentity>('GET', '/api/federation/identity', undefined, options);
}

export function updateFederationIdentity(
  input: UpdateFederationIdentityInput,
  options?: FederationClientOptions,
): Promise<FederationNodeIdentity> {
  return federationRequest<FederationNodeIdentity>('PUT', '/api/federation/identity', input, options);
}

export function createFederationInvite(
  input: CreateFederationInviteInput,
  options?: FederationClientOptions,
): Promise<CreateFederationInviteResult> {
  return federationRequest<CreateFederationInviteResult>('POST', '/api/federation/invites', input, options);
}

export function listFederationInvites(
  conversationId?: string,
  options?: FederationClientOptions,
): Promise<FederationInviteRecord[]> {
  const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
  return federationRequest<FederationInviteRecord[]>('GET', `/api/federation/invites${qs}`, undefined, options);
}

export function revokeFederationInvite(
  inviteId: string,
  options?: FederationClientOptions,
): Promise<{ readonly revoked: true; readonly inviteId: string }> {
  return federationRequest<{ readonly revoked: true; readonly inviteId: string }>(
    'DELETE',
    `/api/federation/invites/${encodeURIComponent(inviteId)}`,
    undefined,
    options,
  );
}

export function joinFederatedRoom(
  input: JoinFederationRoomInput,
  options?: FederationClientOptions,
): Promise<JoinFederationRoomResult> {
  return federationRequest<JoinFederationRoomResult>('POST', '/api/federation/join', input, options);
}

export function getFederatedRoomState(
  conversationId: string,
  options?: FederationClientOptions,
): Promise<FederationRoomState> {
  return federationRequest<FederationRoomState>(
    'GET',
    `/api/federation/rooms/${encodeURIComponent(conversationId)}`,
    undefined,
    options,
  );
}

export function removeFederatedPeer(
  conversationId: string,
  peerNodeId: string,
  options?: FederationClientOptions,
): Promise<{ readonly kicked?: boolean; readonly left?: boolean; readonly roomId: string }> {
  return federationRequest<{ readonly kicked?: boolean; readonly left?: boolean; readonly roomId: string }>(
    'DELETE',
    `/api/federation/rooms/${encodeURIComponent(conversationId)}/peers/${encodeURIComponent(peerNodeId)}`,
    undefined,
    options,
  );
}

export function mountFederatedPartners(
  conversationId: string,
  partnerIds: readonly string[],
  options?: FederationClientOptions,
): Promise<{ readonly roomId: string; readonly mountedAgents: FederationMountedAgentSummary[] }> {
  return federationRequest<{ readonly roomId: string; readonly mountedAgents: FederationMountedAgentSummary[] }>(
    'POST',
    `/api/federation/rooms/${encodeURIComponent(conversationId)}/mount-partners`,
    { partnerIds: [...partnerIds] },
    options,
  );
}

export function updateFederatedTrustPolicy(
  conversationId: string,
  input: { readonly peerNodeId?: string; readonly policy: CrossNodePolicy },
  options?: FederationClientOptions,
): Promise<unknown> {
  return federationRequest<unknown>(
    'PUT',
    `/api/federation/rooms/${encodeURIComponent(conversationId)}/trust-policy`,
    input,
    options,
  );
}
