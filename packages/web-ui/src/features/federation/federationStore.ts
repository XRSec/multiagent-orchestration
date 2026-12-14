/**
 * Purpose: Lightweight reactive store (useSyncExternalStore) caching local federation node identity and per-conversation room states.
 * Context: Coordinates REST reads/mutations via federationClient.ts without bloating daemonStore.ts or types/index.ts.
 * Exports/Usage: Export federationStore, createFederationStore, useFederationRoom, and useFederationIdentity.
 * Prerequisites: React 19, ../../api/federationClient.ts, ../../store/daemonStore.ts.
 */
import { useEffect, useSyncExternalStore } from 'react';
import {
  createFederationInvite,
  getFederatedRoomState,
  getFederationIdentity,
  joinFederatedRoom,
  listFederationInvites,
  mountFederatedPartners,
  removeFederatedPeer,
  resolveJoinedConversationId,
  revokeFederationInvite,
  updateFederatedTrustPolicy,
  updateFederationIdentity,
  type CreateFederationInviteInput,
  type CreateFederationInviteResult,
  type CrossNodePolicy,
  type FederationClientOptions,
  type FederationInviteRecord,
  type FederationNodeIdentity,
  type FederationRoomState,
  type JoinFederationRoomInput,
  type JoinFederationRoomResult,
  type UpdateFederationIdentityInput,
} from '../../api/federationClient.ts';
import { daemonStore } from '../../store/daemonStore.ts';

export interface FederationStoreState {
  readonly identity: FederationNodeIdentity | null;
  readonly identityLoading: boolean;
  readonly identityError: string | null;
  readonly roomByConvId: Readonly<Record<string, FederationRoomState>>;
  readonly invitesByConvId: Readonly<Record<string, readonly FederationInviteRecord[]>>;
  readonly latestInviteByConvId: Readonly<Record<string, CreateFederationInviteResult | null>>;
  readonly loadingByConvId: Readonly<Record<string, boolean>>;
  readonly errorByConvId: Readonly<Record<string, string | null>>;
}

function createInitialFederationState(): FederationStoreState {
  return {
    identity: null,
    identityLoading: false,
    identityError: null,
    roomByConvId: {},
    invitesByConvId: {},
    latestInviteByConvId: {},
    loadingByConvId: {},
    errorByConvId: {},
  };
}

function withDefaultBaseUrl(options?: FederationClientOptions): FederationClientOptions {
  if (options?.baseUrl !== undefined) return options;
  const baseUrl = daemonStore.getState().daemonBaseUrl;
  return { ...options, baseUrl };
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface FederationStore {
  getState(): FederationStoreState;
  subscribe(listener: () => void): () => void;
  reset(): void;
  loadIdentity(options?: FederationClientOptions): Promise<FederationNodeIdentity | null>;
  saveIdentity(input: UpdateFederationIdentityInput, options?: FederationClientOptions): Promise<FederationNodeIdentity>;
  loadRoom(convId: string, options?: FederationClientOptions): Promise<FederationRoomState>;
  generateInvite(
    convId: string,
    opts?: Omit<CreateFederationInviteInput, 'conversationId'>,
    clientOpts?: FederationClientOptions,
  ): Promise<CreateFederationInviteResult>;
  revokeInvite(convId: string, inviteId: string, clientOpts?: FederationClientOptions): Promise<void>;
  joinRoom(input: JoinFederationRoomInput, clientOpts?: FederationClientOptions): Promise<JoinFederationRoomResult>;
  kickPeer(convId: string, peerNodeId: string, clientOpts?: FederationClientOptions): Promise<void>;
  leaveRoom(convId: string, clientOpts?: FederationClientOptions): Promise<void>;
  mountPartners(convId: string, partnerIds: readonly string[], clientOpts?: FederationClientOptions): Promise<void>;
  setTrustPolicy(
    convId: string,
    policy: CrossNodePolicy,
    peerNodeId?: string,
    clientOpts?: FederationClientOptions,
  ): Promise<void>;
}

function buildIdentityActions(
  setState: (updater: (prev: FederationStoreState) => FederationStoreState) => void,
  resolveOpts: (opts?: FederationClientOptions) => FederationClientOptions,
): Pick<FederationStore, 'loadIdentity' | 'saveIdentity'> {
  return {
    async loadIdentity(options) {
      setState((prev) => ({ ...prev, identityLoading: true, identityError: null }));
      try {
        const identity = await getFederationIdentity(resolveOpts(options));
        setState((prev) => ({ ...prev, identity, identityLoading: false, identityError: null }));
        return identity;
      } catch (err) {
        setState((prev) => ({ ...prev, identityLoading: false, identityError: toErrorMessage(err) }));
        return null;
      }
    },
    async saveIdentity(input, options) {
      setState((prev) => ({ ...prev, identityLoading: true, identityError: null }));
      try {
        const identity = await updateFederationIdentity(input, resolveOpts(options));
        setState((prev) => ({ ...prev, identity, identityLoading: false, identityError: null }));
        return identity;
      } catch (err) {
        setState((prev) => ({ ...prev, identityLoading: false, identityError: toErrorMessage(err) }));
        throw err;
      }
    },
  };
}

function buildInviteAndJoinActions(
  setState: (updater: (prev: FederationStoreState) => FederationStoreState) => void,
  loadRoom: FederationStore['loadRoom'],
  resolveOpts: (opts?: FederationClientOptions) => FederationClientOptions,
): Pick<FederationStore, 'generateInvite' | 'revokeInvite' | 'joinRoom'> {
  return {
    async generateInvite(convId, opts, clientOpts) {
      const resolved = resolveOpts(clientOpts);
      const created = await createFederationInvite({ conversationId: convId, ...opts }, resolved);
      setState((prev) => ({
        ...prev,
        latestInviteByConvId: { ...prev.latestInviteByConvId, [convId]: created },
        invitesByConvId: { ...prev.invitesByConvId, [convId]: [created.invite, ...(prev.invitesByConvId[convId] ?? [])] },
      }));
      await loadRoom(convId, resolved).catch(() => null);
      return created;
    },
    async revokeInvite(convId, inviteId, clientOpts) {
      await revokeFederationInvite(inviteId, resolveOpts(clientOpts));
      setState((prev) => ({
        ...prev,
        invitesByConvId: {
          ...prev.invitesByConvId,
          [convId]: (prev.invitesByConvId[convId] ?? []).map((inv) =>
            inv.inviteId === inviteId ? { ...inv, revokedAt: new Date().toISOString() } : inv,
          ),
        },
      }));
    },
    async joinRoom(input, clientOpts) {
      const resolved = resolveOpts(clientOpts);
      const result = await joinFederatedRoom(input, resolved);
      const convId = resolveJoinedConversationId(result);
      if (convId) await loadRoom(convId, resolved).catch(() => null);
      return result;
    },
  };
}

function buildPeerAndPolicyActions(
  loadRoom: FederationStore['loadRoom'],
  resolveOpts: (opts?: FederationClientOptions) => FederationClientOptions,
): Pick<FederationStore, 'kickPeer' | 'leaveRoom' | 'mountPartners' | 'setTrustPolicy'> {
  return {
    async kickPeer(convId, peerNodeId, clientOpts) {
      const resolved = resolveOpts(clientOpts);
      await removeFederatedPeer(convId, peerNodeId, resolved);
      await loadRoom(convId, resolved);
    },
    async leaveRoom(convId, clientOpts) {
      const resolved = resolveOpts(clientOpts);
      await removeFederatedPeer(convId, 'self', resolved);
      await loadRoom(convId, resolved);
    },
    async mountPartners(convId, partnerIds, clientOpts) {
      const resolved = resolveOpts(clientOpts);
      await mountFederatedPartners(convId, partnerIds, resolved);
      await loadRoom(convId, resolved);
    },
    async setTrustPolicy(convId, policy, peerNodeId, clientOpts) {
      const resolved = resolveOpts(clientOpts);
      await updateFederatedTrustPolicy(convId, { policy, ...(peerNodeId ? { peerNodeId } : {}) }, resolved);
      await loadRoom(convId, resolved);
    },
  };
}

function buildLoadRoomAction(
  setState: (updater: (prev: FederationStoreState) => FederationStoreState) => void,
  resolveOpts: (opts?: FederationClientOptions) => FederationClientOptions,
): FederationStore['loadRoom'] {
  return async (convId, options) => {
    const resolved = resolveOpts(options);
    setState((prev) => ({ ...prev, loadingByConvId: { ...prev.loadingByConvId, [convId]: true }, errorByConvId: { ...prev.errorByConvId, [convId]: null } }));
    try {
      const roomState = await getFederatedRoomState(convId, resolved);
      const invites = roomState.room?.role === 'host' ? await listFederationInvites(convId, resolved).catch(() => []) : [];
      setState((prev) => ({
        ...prev,
        roomByConvId: { ...prev.roomByConvId, [convId]: roomState },
        invitesByConvId: { ...prev.invitesByConvId, [convId]: invites },
        loadingByConvId: { ...prev.loadingByConvId, [convId]: false },
      }));
      return roomState;
    } catch (err) {
      setState((prev) => ({ ...prev, loadingByConvId: { ...prev.loadingByConvId, [convId]: false }, errorByConvId: { ...prev.errorByConvId, [convId]: toErrorMessage(err) } }));
      throw err;
    }
  };
}

export function createFederationStore(defaultOptions?: FederationClientOptions): FederationStore {
  let state = createInitialFederationState();
  const listeners = new Set<() => void>();
  const resolveOpts = (opts?: FederationClientOptions): FederationClientOptions =>
    withDefaultBaseUrl(opts ?? defaultOptions);
  const setState = (updater: (prev: FederationStoreState) => FederationStoreState): void => {
    const next = updater(state);
    if (Object.is(state, next)) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const loadRoom = buildLoadRoomAction(setState, resolveOpts);
  return {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    reset() { state = createInitialFederationState(); for (const listener of listeners) listener(); },
    loadRoom,
    ...buildIdentityActions(setState, resolveOpts),
    ...buildInviteAndJoinActions(setState, loadRoom, resolveOpts),
    ...buildPeerAndPolicyActions(loadRoom, resolveOpts),
  };
}

export const federationStore = createFederationStore();

function useFederationSlice<T>(selector: (s: FederationStoreState) => T): T {
  return useSyncExternalStore(
    federationStore.subscribe,
    () => selector(federationStore.getState()),
    () => selector(federationStore.getState()),
  );
}

export function useFederationIdentity() {
  const identity = useFederationSlice((s) => s.identity);
  const loading = useFederationSlice((s) => s.identityLoading);
  const error = useFederationSlice((s) => s.identityError);
  useEffect(() => {
    const s = federationStore.getState();
    if (!s.identity && !s.identityLoading) void federationStore.loadIdentity();
  }, []);
  return { identity, loading, error };
}

function readMapValue<T>(map: Readonly<Record<string, T>>, key: string | null | undefined, fallback: T): T {
  return key && key in map ? map[key]! : fallback;
}

export function useFederationRoom(convId: string | null | undefined) {
  const roomState = useFederationSlice((s) => readMapValue<FederationRoomState | null>(s.roomByConvId, convId, null));
  const invites = useFederationSlice((s) => readMapValue(s.invitesByConvId, convId, EMPTY_INVITES));
  const latestInvite = useFederationSlice((s) => readMapValue<CreateFederationInviteResult | null>(s.latestInviteByConvId, convId, null));
  const loading = useFederationSlice((s) => readMapValue(s.loadingByConvId, convId, false));
  const error = useFederationSlice((s) => readMapValue<string | null>(s.errorByConvId, convId, null));

  useEffect(() => {
    if (!convId) return;
    const s = federationStore.getState();
    if (!(convId in s.roomByConvId) && !s.loadingByConvId[convId]) void federationStore.loadRoom(convId).catch(() => null);
  }, [convId]);

  return { roomState, invites, latestInvite, loading, error };
}

const EMPTY_INVITES: readonly FederationInviteRecord[] = [];
