/**
 * Purpose: Atomic persistence store for Cindy-style composite Smart Routes (<dataDir>/smart-routes.json).
 * Context: Stores ordered multi-engine/multi-provider model failover routes for @multiagent/daemon-server.
 * Exports/Usage: Export SmartRouteStore from './smart-route-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and ../contracts-settings.ts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SmartRouteRecordSchema,
  UpsertSmartRouteInputSchema,
  type SmartRouteRecord,
  type SmartRouteSource,
  type UpsertSmartRouteInput,
} from '../contracts-settings.ts';
import {
  normalizeSmartRoutePriorityPreset,
  normalizeSmartRouteSourceWeight,
} from './smart-route-resolver.ts';

interface PersistedSmartRoutesPayload {
  readonly version: 1;
  readonly routes: readonly SmartRouteRecord[];
  readonly updatedAt: string;
}

function normalizeSource(source: SmartRouteSource): SmartRouteSource {
  const hasWeight = typeof source.weight === 'number' && Number.isFinite(source.weight);
  return {
    engine: source.engine,
    ...(source.providerId ? { providerId: source.providerId } : {}),
    ...(source.providerName ? { providerName: source.providerName } : {}),
    modelId: source.modelId,
    ...(source.label ? { label: source.label } : {}),
    ...(source.effortLevel ? { effortLevel: source.effortLevel } : {}),
    ...(source.tier ? { tier: source.tier } : {}),
    ...(hasWeight ? { weight: normalizeSmartRouteSourceWeight(source.weight) } : {}),
  };
}

function generateStableSlug(name: string, existingIds: ReadonlySet<string>): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const hashSuffix = crypto.createHash('sha256').update(name.trim()).digest('hex').slice(0, 8);
  const base = ascii.length > 0 ? ascii : `route-${hashSuffix}`;
  if (!existingIds.has(base)) return base;
  let counter = 2;
  while (existingIds.has(`${base}-${counter}`)) counter += 1;
  return `${base}-${counter}`;
}

function parseRoutesPayload(raw: unknown): SmartRouteRecord[] {
  const candidates = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { routes?: unknown }).routes)
      ? (raw as { routes: unknown[] }).routes
      : [];
  const valid: SmartRouteRecord[] = [];
  for (const item of candidates) {
    const parsed = SmartRouteRecordSchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid;
}

export class SmartRouteStore {
  readonly #filePath: string;

  constructor(dataDir: string) {
    this.#filePath = path.join(path.resolve(dataDir), 'smart-routes.json');
  }

  get filePath(): string {
    return this.#filePath;
  }

  listRoutes(): SmartRouteRecord[] {
    return this.#readRoutes();
  }

  getRoute(id: string): SmartRouteRecord | null {
    const targetId = id.trim();
    if (!targetId) return null;
    return this.#readRoutes().find((route) => route.id === targetId) ?? null;
  }

  upsertRoute(input: UpsertSmartRouteInput): SmartRouteRecord {
    const parsed = UpsertSmartRouteInputSchema.safeParse(input);
    if (!parsed.success) {
      const summary = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'route'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid smart route input: ${summary}`);
    }
    const routes = this.#readRoutes();
    const existingIds = new Set(routes.map((r) => r.id));
    const data = parsed.data;
    const id = data.id ?? generateStableSlug(data.name, existingIds);
    const priorityPreset =
      data.priorityPreset !== undefined ? normalizeSmartRoutePriorityPreset(data.priorityPreset) : undefined;
    const record: SmartRouteRecord = {
      id,
      name: data.name,
      ...(data.description && data.description.length > 0 ? { description: data.description } : {}),
      strategy: data.strategy ?? 'ordered',
      ...(priorityPreset ? { priorityPreset } : {}),
      sources: data.sources.map(normalizeSource),
      updatedAt: new Date().toISOString(),
    };
    const idx = routes.findIndex((r) => r.id === id);
    const nextRoutes = idx >= 0 ? routes.map((r, i) => (i === idx ? record : r)) : [...routes, record];
    this.#writeRoutes(nextRoutes);
    return record;
  }

  deleteRoute(id: string): boolean {
    const targetId = id.trim();
    if (!targetId) return false;
    const routes = this.#readRoutes();
    const nextRoutes = routes.filter((r) => r.id !== targetId);
    if (nextRoutes.length === routes.length) return false;
    this.#writeRoutes(nextRoutes);
    return true;
  }

  pruneProviderSources(providerId: string): { updatedRoutes: SmartRouteRecord[]; prunedCount: number } {
    const targetId = providerId.trim();
    const routes = this.#readRoutes();
    if (!targetId || routes.length === 0) return { updatedRoutes: routes, prunedCount: 0 };
    let prunedCount = 0;
    const now = new Date().toISOString();
    const updatedRoutes = routes.map((route) => {
      const nextSources = route.sources.filter((source) => source.providerId !== targetId);
      const removed = route.sources.length - nextSources.length;
      if (removed === 0) return route;
      prunedCount += removed;
      return { ...route, sources: nextSources, updatedAt: now };
    });
    if (prunedCount > 0) this.#writeRoutes(updatedRoutes);
    return { updatedRoutes, prunedCount };
  }

  #readRoutes(): SmartRouteRecord[] {
    if (!fs.existsSync(this.#filePath)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.#filePath, 'utf8')) as unknown;
      return parseRoutesPayload(raw);
    } catch {
      return [];
    }
  }

  #writeRoutes(routes: readonly SmartRouteRecord[]): void {
    const dir = path.dirname(this.#filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: PersistedSmartRoutesPayload = {
      version: 1,
      routes,
      updatedAt: new Date().toISOString(),
    };
    const tmpPath = `${this.#filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.#filePath);
  }
}
