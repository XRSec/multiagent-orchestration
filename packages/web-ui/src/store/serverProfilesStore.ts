/**
 * Purpose: Client-side remote HTTP server profiles registry persisted in localStorage independently of any active daemon.
 * Context: Prevents lockouts when switching to an offline remote server and supplies per-host Bearer auth headers for cross-origin requests.
 * Exports/Usage: Export SERVER_PROFILES_STORAGE_KEY, LOCAL_SERVER_ID, URL helpers, createServerProfilesStore, serverProfilesStore, useServerProfilesStore, and top-level helpers.
 * Prerequisites: React 19 (useSyncExternalStore), Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useSyncExternalStore } from 'react';
import { i18n } from '../i18n/index.ts';

export const SERVER_PROFILES_STORAGE_KEY = 'mbot.serverProfiles.v1';
export const LOCAL_SERVER_ID = 'local';

export interface SavedRemoteServerProfile {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly password: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ServerProfilesState {
  readonly activeServerId: string;
  readonly profiles: readonly SavedRemoteServerProfile[];
}

export interface ServerProfileInput {
  readonly id?: string;
  readonly name: string;
  readonly url: string;
  readonly password?: string;
}

export type ServerUrlValidationResult =
  | { readonly valid: true; readonly url: string }
  | { readonly valid: false; readonly error: string };

export interface ServerProfilesStore {
  getState(): ServerProfilesState;
  subscribe(listener: () => void): () => void;
  addProfile(input: ServerProfileInput): SavedRemoteServerProfile;
  updateProfile(id: string, patch: Partial<Omit<ServerProfileInput, 'id'>>): SavedRemoteServerProfile | null;
  removeProfile(id: string): boolean;
  setActiveServerId(id: string): string;
  getActiveProfile(): SavedRemoteServerProfile | null;
  isRemoteActive(): boolean;
  getAuthHeader(targetBaseUrl?: string): string | null;
  syncActiveRemoteProfileByUrl(url: string, name?: string): SavedRemoteServerProfile | null;
  reset(): void;
}

function resolveBrowserStorage(): Storage | null {
  if (typeof globalThis.window === 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (!desc || !('value' in desc)) return null;
  }
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return trimmed.replace(/\/+$/, '');
    }
    const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function validateServerUrl(raw: string): ServerUrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: i18n.t('workspace:store.serverUrlRequired') };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: i18n.t('workspace:store.serverUrlInvalid') };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: i18n.t('workspace:store.serverUrlProtocol') };
  }
  if (!parsed.hostname) {
    return { valid: false, error: i18n.t('workspace:store.serverUrlNoHost') };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: i18n.t('workspace:store.serverUrlNoCreds') };
  }
  return { valid: true, url: normalizeServerUrl(parsed.toString()) };
}

function createProfileId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return `srv_${randomUuid.slice(0, 12)}`;
  return `srv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function readNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function normalizeProfileRecord(raw: unknown): SavedRemoteServerProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = readNonEmptyString(rec.id, '');
  const check = validateServerUrl(typeof rec.url === 'string' ? rec.url : '');
  if (!id || id === LOCAL_SERVER_ID || !check.valid) return null;
  const now = new Date().toISOString();
  const createdAt = readNonEmptyString(rec.createdAt, now);
  return {
    id,
    name: readNonEmptyString(rec.name, new URL(check.url).host),
    url: check.url,
    password: typeof rec.password === 'string' ? rec.password : '',
    createdAt,
    updatedAt: readNonEmptyString(rec.updatedAt, createdAt),
  };
}

function collectUniqueProfiles(rawList: unknown[]): { profiles: SavedRemoteServerProfile[]; seenIds: Set<string> } {
  const profiles: SavedRemoteServerProfile[] = [];
  const seenIds = new Set<string>();
  for (const item of rawList) {
    const normalized = normalizeProfileRecord(item);
    if (!normalized || seenIds.has(normalized.id)) continue;
    seenIds.add(normalized.id);
    profiles.push(normalized);
  }
  return { profiles, seenIds };
}

function readStoredProfilesState(storage: Storage | null): ServerProfilesState {
  const raw = storage?.getItem(SERVER_PROFILES_STORAGE_KEY);
  if (!raw) return { activeServerId: LOCAL_SERVER_ID, profiles: [] };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    const { profiles, seenIds } = collectUniqueProfiles(Array.isArray(parsed?.profiles) ? parsed.profiles : []);
    const rawActive = readNonEmptyString(parsed?.activeServerId, LOCAL_SERVER_ID);
    const activeServerId = rawActive !== LOCAL_SERVER_ID && seenIds.has(rawActive) ? rawActive : LOCAL_SERVER_ID;
    return { activeServerId, profiles };
  } catch {
    return { activeServerId: LOCAL_SERVER_ID, profiles: [] };
  }
}

function writeStoredProfilesState(storage: Storage | null, state: ServerProfilesState): void {
  if (!storage) return;
  try {
    storage.setItem(SERVER_PROFILES_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / private-browsing failures.
  }
}

function resolveValidatedProfileInput(input: ServerProfileInput): { name: string; url: string; password: string } {
  const checked = validateServerUrl(input.url);
  if (!checked.valid) throw new Error(checked.error);
  const hostFallback = new URL(checked.url).host;
  const name = input.name.trim() || hostFallback;
  return { name, url: checked.url, password: input.password ?? '' };
}

function buildNewProfile(input: ServerProfileInput): SavedRemoteServerProfile {
  const resolved = resolveValidatedProfileInput(input);
  const now = new Date().toISOString();
  const candidateId = input.id?.trim();
  const id = candidateId && candidateId !== LOCAL_SERVER_ID ? candidateId : createProfileId();
  return { id, ...resolved, createdAt: now, updatedAt: now };
}

function applyProfilePatch(
  existing: SavedRemoteServerProfile,
  patch: Partial<Omit<ServerProfileInput, 'id'>>,
): SavedRemoteServerProfile {
  const nextUrl = patch.url !== undefined ? validateServerUrl(patch.url) : { valid: true as const, url: existing.url };
  if (!nextUrl.valid) throw new Error(nextUrl.error);
  const nextName = patch.name !== undefined ? patch.name.trim() || new URL(nextUrl.url).host : existing.name;
  const nextPassword = patch.password !== undefined ? patch.password : existing.password;
  return { ...existing, name: nextName, url: nextUrl.url, password: nextPassword, updatedAt: new Date().toISOString() };
}

function buildProfileActions(
  getState: () => ServerProfilesState,
  commit: (next: ServerProfilesState) => void,
): Pick<ServerProfilesStore, 'addProfile' | 'updateProfile' | 'removeProfile' | 'setActiveServerId'> {
  return {
    addProfile(input) {
      const profile = buildNewProfile(input);
      const st = getState();
      commit({ ...st, profiles: [...st.profiles.filter((p) => p.id !== profile.id), profile] });
      return profile;
    },
    updateProfile(id, patch) {
      const st = getState();
      const existing = st.profiles.find((p) => p.id === id);
      if (!existing) return null;
      const updated = applyProfilePatch(existing, patch);
      commit({ ...st, profiles: st.profiles.map((p) => (p.id === id ? updated : p)) });
      return updated;
    },
    removeProfile(id) {
      const st = getState();
      const nextProfiles = st.profiles.filter((p) => p.id !== id);
      if (nextProfiles.length === st.profiles.length) return false;
      commit({ activeServerId: st.activeServerId === id ? LOCAL_SERVER_ID : st.activeServerId, profiles: nextProfiles });
      return true;
    },
    setActiveServerId(id) {
      const st = getState();
      const target = id !== LOCAL_SERVER_ID && st.profiles.some((p) => p.id === id) ? id : LOCAL_SERVER_ID;
      if (target !== st.activeServerId) commit({ ...st, activeServerId: target });
      return target;
    },
  };
}

export function createServerProfilesStore(customStorage?: Storage | null): ServerProfilesStore {
  const getBackingStorage = (): Storage | null =>
    customStorage !== undefined ? customStorage : resolveBrowserStorage();
  let state = readStoredProfilesState(getBackingStorage());
  const listeners = new Set<() => void>();
  const commit = (next: ServerProfilesState): void => {
    state = next;
    writeStoredProfilesState(getBackingStorage(), next);
    for (const listener of listeners) listener();
  };
  const getActiveProfile = (): SavedRemoteServerProfile | null =>
    state.activeServerId === LOCAL_SERVER_ID ? null : (state.profiles.find((p) => p.id === state.activeServerId) ?? null);
  const actions = buildProfileActions(() => state, commit);
  return {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    ...actions,
    getActiveProfile,
    isRemoteActive: () => getActiveProfile() !== null,
    getAuthHeader(targetBaseUrl) {
      const profile = getActiveProfile();
      if (!profile || profile.password.length === 0) return null;
      if (targetBaseUrl !== undefined && normalizeServerUrl(targetBaseUrl) !== normalizeServerUrl(profile.url)) return null;
      return `Bearer ${profile.password}`;
    },
    syncActiveRemoteProfileByUrl(url, name) {
      const checked = validateServerUrl(url);
      if (!checked.valid) return null;
      const existing = state.profiles.find((p) => normalizeServerUrl(p.url) === checked.url);
      if (existing) {
        const nextName = name?.trim();
        const res = nextName && nextName !== existing.name ? actions.updateProfile(existing.id, { name: nextName }) : existing;
        actions.setActiveServerId(existing.id);
        return res ?? existing;
      }
      const created = actions.addProfile({ name: name?.trim() || new URL(checked.url).host, url: checked.url });
      actions.setActiveServerId(created.id);
      return created;
    },
    reset: () => commit({ activeServerId: LOCAL_SERVER_ID, profiles: [] }),
  };
}

export const serverProfilesStore = createServerProfilesStore();

export function useServerProfilesStore<T = ServerProfilesState>(selector?: (state: ServerProfilesState) => T): T {
  const snap = (): T => {
    const current = serverProfilesStore.getState();
    return selector ? selector(current) : (current as unknown as T);
  };
  return useSyncExternalStore(serverProfilesStore.subscribe, snap, snap);
}

export const addServerProfile = (input: ServerProfileInput): SavedRemoteServerProfile =>
  serverProfilesStore.addProfile(input);

export const updateServerProfile = (
  id: string,
  patch: Partial<Omit<ServerProfileInput, 'id'>>,
): SavedRemoteServerProfile | null => serverProfilesStore.updateProfile(id, patch);

export const removeServerProfile = (id: string): boolean => serverProfilesStore.removeProfile(id);

export const setActiveServerId = (id: string): string => serverProfilesStore.setActiveServerId(id);

export const getActiveServerProfile = (): SavedRemoteServerProfile | null => serverProfilesStore.getActiveProfile();

export const getActiveServerAuthHeader = (targetBaseUrl?: string): string | null =>
  serverProfilesStore.getAuthHeader(targetBaseUrl);

export const isRemoteServerActive = (): boolean => serverProfilesStore.isRemoteActive();

export const syncActiveRemoteProfileByUrl = (url: string, name?: string): SavedRemoteServerProfile | null =>
  serverProfilesStore.syncActiveRemoteProfileByUrl(url, name);
