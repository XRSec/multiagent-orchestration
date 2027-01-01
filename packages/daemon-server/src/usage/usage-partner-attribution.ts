/**
 * Purpose: Read-only SQLite and AGY conversation_summaries.db session-to-partner & subagent attribution index.
 * Context: Joins daemon.sqlite tables with AGY parent_conversation_id chains and Claude subagent transcripts.
 * Exports/Usage: Export buildPartnerAttributionIndex, createEmptyPartnerAttributionIndex, and tracker re-exports.
 * Prerequisites: Node >= 22.18.0 (node:sqlite DatabaseSync, erasableSyntaxOnly: true), ./types.ts, ./usage-partner-tracker.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dt } from '../i18n/index.ts';
import type { RawUsageRecord, UsageSourceRoots, UsageSubagentKind } from './types.ts';

export { createPartnerAggregationTracker, type PartnerAggregationTracker } from './usage-partner-tracker.ts';

export const UNASSIGNED_PARTNER_ID = '__unassigned__';
export const UNASSIGNED_PARTNER_NAME = dt('usage.unassignedPartnerName', undefined, 'zh-CN');
export const COMPANION_PARTNER_ID = 'companion_distiller';
const MAX_PARENT_WALK_DEPTH = 12;

export interface ResolvedPartnerAttribution {
  readonly partnerId: string;
  readonly partnerName: string;
  readonly isUnassigned: boolean;
  readonly isSubagent: boolean;
  readonly subagentKind?: UsageSubagentKind;
  readonly subagentRole?: string;
}

export interface PartnerAttributionIndex {
  resolve(record: RawUsageRecord): ResolvedPartnerAttribution;
}

interface AgySummaryRow {
  readonly agentName: string;
  readonly parentId: string;
  readonly nestingDepth: number;
}

interface ManagedRunMeta {
  readonly partnerId: string;
  readonly role: string;
}

interface AttributionMaps {
  readonly partnerNames: Map<string, string>;
  readonly directSessions: Map<string, string>;
  readonly managedRuns: Map<string, ManagedRunMeta>;
  readonly agySummaries: Map<string, AgySummaryRow>;
}

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function openReadOnlyDb(dbPath: string): DatabaseSync | null {
  try {
    if (!fs.existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  } catch {
    return null;
  }
}

function safeQueryAll(db: DatabaseSync, sql: string): Array<Record<string, unknown>> {
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } catch {
    return [];
  }
}

function loadPartnersTable(db: DatabaseSync, partnerNames: Map<string, string>): void {
  for (const r of safeQueryAll(db, 'SELECT partner_id, name FROM partners')) {
    const id = cleanStr(r['partner_id']);
    if (id) partnerNames.set(id, cleanStr(r['name']) || id);
  }
}

function loadSessionTablePairs(
  db: DatabaseSync,
  sql: string,
  target: Map<string, string>,
  overwrite: boolean,
): void {
  for (const r of safeQueryAll(db, sql)) {
    const sid = cleanStr(r['external_session_id']);
    const pid = cleanStr(r['partner_id']);
    if (!sid || !pid) continue;
    if (overwrite || !target.has(sid)) target.set(sid, pid);
  }
}

function loadCompanionAndManagedTables(db: DatabaseSync, maps: AttributionMaps): void {
  for (const r of safeQueryAll(db, 'SELECT external_session_id FROM companion_sessions WHERE external_session_id IS NOT NULL')) {
    const sid = cleanStr(r['external_session_id']);
    if (sid && !maps.directSessions.has(sid)) maps.directSessions.set(sid, COMPANION_PARTNER_ID);
  }
  for (const r of safeQueryAll(db, 'SELECT external_session_id, parent_partner_id, role, title FROM managed_harness_runs WHERE external_session_id IS NOT NULL')) {
    const sid = cleanStr(r['external_session_id']);
    const pid = cleanStr(r['parent_partner_id']);
    if (!sid || !pid) continue;
    const role = cleanStr(r['role']) || cleanStr(r['title']) || 'managed-harness';
    maps.managedRuns.set(sid, { partnerId: pid, role });
  }
}

function loadDaemonSqliteAttribution(dbPath: string | undefined, maps: AttributionMaps): void {
  if (!dbPath) return;
  const db = openReadOnlyDb(dbPath);
  if (!db) return;
  try {
    loadPartnersTable(db, maps.partnerNames);
    loadSessionTablePairs(db, 'SELECT external_session_id, partner_id FROM partner_thread_sessions WHERE external_session_id IS NOT NULL', maps.directSessions, true);
    loadSessionTablePairs(db, 'SELECT external_session_id, partner_id FROM session_epochs WHERE external_session_id IS NOT NULL', maps.directSessions, false);
    loadCompanionAndManagedTables(db, maps);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function collectManagedAgySummaryDbs(managedDir: string | undefined, add: (p: string) => void): void {
  if (!managedDir) return;
  try {
    for (const entry of fs.readdirSync(managedDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        add(path.join(managedDir, entry.name, '.gemini', 'antigravity-cli', 'conversation_summaries.db'));
      }
    }
  } catch { /* ignore */ }
}

function discoverAgySummaryDbPaths(roots?: UsageSourceRoots): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    const resolved = path.resolve(candidate);
    if (!seen.has(resolved)) { seen.add(resolved); paths.push(resolved); }
  };
  for (const explicit of roots?.agySummaryDbPaths ?? []) add(explicit);

  const managedDir =
    roots?.agyManagedAccountsDir ??
    (roots?.stateDir ? path.join(roots.stateDir, 'engines', 'antigravity', 'accounts') : undefined);
  collectManagedAgySummaryDbs(managedDir, add);
  if (roots?.stateDir) {
    add(path.join(roots.stateDir, 'engines', 'antigravity', 'api-home', '.gemini', 'antigravity-cli', 'conversation_summaries.db'));
    add(path.join(roots.stateDir, 'engines', 'antigravity', 'home', '.gemini', 'antigravity-cli', 'conversation_summaries.db'));
  }

  const globalDirs = roots?.agyGlobalDirs ?? [
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
  ];
  for (const convDir of globalDirs) add(path.join(path.dirname(convDir), 'conversation_summaries.db'));
  return paths;
}

function readConversationParentsMap(db: DatabaseSync): Map<string, string> {
  const parentFallback = new Map<string, string>();
  for (const r of safeQueryAll(db, 'SELECT conversation_id, parent_id FROM conversation_parents')) {
    const cid = cleanStr(r['conversation_id']);
    const pid = cleanStr(r['parent_id']);
    if (cid && pid) parentFallback.set(cid, pid);
  }
  return parentFallback;
}

function mergeAgySummaryRow(out: Map<string, AgySummaryRow>, cid: string, incoming: AgySummaryRow): void {
  const prev = out.get(cid);
  if (!prev) { out.set(cid, incoming); return; }
  out.set(cid, {
    agentName: prev.agentName || incoming.agentName,
    parentId: prev.parentId || incoming.parentId,
    nestingDepth: Math.max(prev.nestingDepth, incoming.nestingDepth),
  });
}

function loadSingleAgySummaryDb(dbPath: string, out: Map<string, AgySummaryRow>): void {
  const db = openReadOnlyDb(dbPath);
  if (!db) return;
  try {
    const parentFallback = readConversationParentsMap(db);
    for (const r of safeQueryAll(db, 'SELECT conversation_id, agent_name, parent_conversation_id, nesting_depth FROM conversation_summaries')) {
      const cid = cleanStr(r['conversation_id']);
      if (!cid) continue;
      const rawDepth = r['nesting_depth'];
      mergeAgySummaryRow(out, cid, {
        agentName: cleanStr(r['agent_name']),
        parentId: cleanStr(r['parent_conversation_id']) || parentFallback.get(cid) || '',
        nestingDepth: typeof rawDepth === 'number' && Number.isFinite(rawDepth) ? rawDepth : 0,
      });
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function resolveDisplayName(partnerId: string, partnerNames: ReadonlyMap<string, string>): string {
  if (partnerId === UNASSIGNED_PARTNER_ID) return dt('usage.unassignedPartnerName');
  return partnerNames.get(partnerId) ?? (partnerId === COMPANION_PARTNER_ID ? dt('usage.companionDefaultName') : partnerId);
}

function normalizePartnerCandidate(raw: string, partnerNames: ReadonlyMap<string, string>): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (partnerNames.has(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  return partnerNames.has(lower) ? lower : trimmed;
}

function collectParentChain(
  startSessionId: string,
  summaries: ReadonlyMap<string, AgySummaryRow>,
): { readonly chain: readonly string[]; readonly cycled: boolean } {
  const visited = new Set<string>([startSessionId]);
  const chain: string[] = [];
  let cursor = summaries.get(startSessionId)?.parentId ?? '';
  for (let depth = 0; depth < MAX_PARENT_WALK_DEPTH && cursor; depth += 1) {
    if (visited.has(cursor)) return { chain, cycled: true };
    visited.add(cursor);
    chain.push(cursor);
    cursor = summaries.get(cursor)?.parentId ?? '';
  }
  return { chain, cycled: false };
}

function walkAgyParentChain(startSessionId: string, maps: AttributionMaps): string {
  const { chain, cycled } = collectParentChain(startSessionId, maps.agySummaries);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const id = chain[i]!;
    const hit = maps.directSessions.get(id) ?? maps.managedRuns.get(id)?.partnerId;
    if (hit) return hit;
  }
  if (cycled) return '';
  const rootId = chain[chain.length - 1];
  const rootAgent = rootId ? maps.agySummaries.get(rootId)?.agentName ?? '' : '';
  return normalizePartnerCandidate(rootAgent, maps.partnerNames);
}

function buildAttributionResult(
  partnerId: string,
  maps: AttributionMaps,
  subagent?: { readonly kind: UsageSubagentKind; readonly role: string },
): ResolvedPartnerAttribution {
  const resolvedId = partnerId || UNASSIGNED_PARTNER_ID;
  return {
    partnerId: resolvedId,
    partnerName: resolveDisplayName(resolvedId, maps.partnerNames),
    isUnassigned: resolvedId === UNASSIGNED_PARTNER_ID,
    isSubagent: Boolean(subagent),
    ...(subagent ? { subagentKind: subagent.kind, subagentRole: subagent.role } : {}),
  };
}

function resolveAgySubagent(record: RawUsageRecord, maps: AttributionMaps): ResolvedPartnerAttribution | null {
  if (record.provider !== 'agy') return null;
  const summary = maps.agySummaries.get(record.sessionId);
  if (!summary || (summary.parentId === '' && summary.nestingDepth <= 0)) return null;
  const rootPartner = walkAgyParentChain(record.sessionId, maps);
  return buildAttributionResult(rootPartner, maps, { kind: 'native', role: summary.agentName || 'subagent' });
}

function resolveSubagentAttribution(record: RawUsageRecord, maps: AttributionMaps): ResolvedPartnerAttribution | null {
  const managed = maps.managedRuns.get(record.sessionId);
  if (managed) return buildAttributionResult(managed.partnerId, maps, { kind: 'managed', role: managed.role });
  if (record.provider === 'claude-code' && record.isNativeSubagent) {
    const parentId = record.parentSessionId ?? '';
    const parentPartner = maps.directSessions.get(parentId) ?? maps.managedRuns.get(parentId)?.partnerId ?? '';
    return buildAttributionResult(parentPartner, maps, { kind: 'native', role: record.subagentRoleHint || 'claude-subagent' });
  }
  return resolveAgySubagent(record, maps);
}

function resolveRecordAttribution(record: RawUsageRecord, maps: AttributionMaps): ResolvedPartnerAttribution {
  const sub = resolveSubagentAttribution(record, maps);
  if (sub) return sub;
  const directPartner = maps.directSessions.get(record.sessionId);
  if (directPartner) return buildAttributionResult(directPartner, maps);
  if (record.provider === 'agy' && record.scope === 'mbot') {
    const agent = normalizePartnerCandidate(maps.agySummaries.get(record.sessionId)?.agentName ?? '', maps.partnerNames);
    if (agent) return buildAttributionResult(agent, maps);
  }
  return buildAttributionResult(UNASSIGNED_PARTNER_ID, maps);
}

export function buildPartnerAttributionIndex(roots?: UsageSourceRoots): PartnerAttributionIndex {
  const maps: AttributionMaps = {
    partnerNames: new Map(),
    directSessions: new Map(),
    managedRuns: new Map(),
    agySummaries: new Map(),
  };
  const daemonDbPath = roots?.daemonDbPath ?? (roots?.stateDir ? path.join(roots.stateDir, 'daemon.sqlite') : undefined);
  loadDaemonSqliteAttribution(daemonDbPath, maps);
  for (const summaryDbPath of discoverAgySummaryDbPaths(roots)) {
    loadSingleAgySummaryDb(summaryDbPath, maps.agySummaries);
  }
  return { resolve: (record: RawUsageRecord) => resolveRecordAttribution(record, maps) };
}

export function createEmptyPartnerAttributionIndex(): PartnerAttributionIndex {
  const emptyMaps: AttributionMaps = {
    partnerNames: new Map(),
    directSessions: new Map(),
    managedRuns: new Map(),
    agySummaries: new Map(),
  };
  return { resolve: (record: RawUsageRecord) => resolveRecordAttribution(record, emptyMaps) };
}
