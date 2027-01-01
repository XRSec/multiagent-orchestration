/**
 * Purpose: Byte-budget calculation and shrink-safe hard budget enforcement for memory curation mutations.
 * Context: Enforces 1500-char item limits, 6 KB soft warnings, and 12 KB shrink-always-allowed hard limits on group S-* digests.
 * Exports/Usage: Export budget constants, isCuratedGroupDigestKey, sumActiveContentBytes, computeGroupBudgetSummary, computePartnerBudgetSummary, simulateGroupDigestPatches, and assertGroupHardBudget.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS, node:sqlite) and @multiagent/agent-bridge.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { CurationMemoryBudgetSummary, GroupDigestPatch } from '@multiagent/agent-bridge';
import type { BlackboardDigestRecord } from './types.ts';

export const MAX_CURATION_ITEM_CHARS = 1_500;
export const GROUP_MEMORY_SOFT_BYTES = 6_144;
export const GROUP_MEMORY_HARD_BYTES = 12_288;
export const PARTNER_MEMORY_SOFT_BYTES = 3_072;
export const PARTNER_MEMORY_HARD_BYTES = 0;

export function isCuratedGroupDigestKey(keyId: unknown): boolean {
  return typeof keyId === 'string' && keyId.startsWith('S-');
}

export function sumActiveContentBytes(items: readonly { readonly content?: unknown }[]): number {
  let total = 0;
  for (const item of items) {
    total += Buffer.byteLength(String(item.content ?? ''), 'utf8');
  }
  return total;
}

export function computeGroupBudgetSummary(
  digests: readonly { readonly keyId?: unknown; readonly content?: unknown }[],
): CurationMemoryBudgetSummary {
  const curatedDigests = digests.filter((digest) => isCuratedGroupDigestKey(digest.keyId));
  const activeBytes = sumActiveContentBytes(curatedDigests);
  return {
    activeCount: curatedDigests.length,
    activeBytes,
    softLimitBytes: GROUP_MEMORY_SOFT_BYTES,
    hardLimitBytes: GROUP_MEMORY_HARD_BYTES,
    overSoftLimit: activeBytes > GROUP_MEMORY_SOFT_BYTES,
    overHardLimit: activeBytes > GROUP_MEMORY_HARD_BYTES,
  };
}

export function computePartnerBudgetSummary(
  memories: readonly { readonly content?: unknown }[],
): CurationMemoryBudgetSummary {
  const activeBytes = sumActiveContentBytes(memories);
  return {
    activeCount: memories.length,
    activeBytes,
    softLimitBytes: PARTNER_MEMORY_SOFT_BYTES,
    hardLimitBytes: PARTNER_MEMORY_HARD_BYTES,
    overSoftLimit: activeBytes > PARTNER_MEMORY_SOFT_BYTES,
    overHardLimit: false,
  };
}

function nextSimulatedKeyId(allGroupKeys: Set<string>): string {
  let maxNum = 0;
  for (const keyId of allGroupKeys) {
    const match = /^S-(\d+)$/.exec(keyId);
    if (match) maxNum = Math.max(maxNum, Number(match[1]));
  }
  const next = `S-${maxNum + 1}`;
  allGroupKeys.add(next);
  return next;
}

export function simulateGroupDigestPatches(
  db: DatabaseSync,
  conversationId: string,
  activeDigests: readonly BlackboardDigestRecord[],
  patches: readonly GroupDigestPatch[],
): number {
  const activeMap = new Map<string, string>();
  for (const digest of activeDigests) {
    if (isCuratedGroupDigestKey(digest.keyId)) {
      activeMap.set(digest.keyId, digest.content);
    }
  }
  const rows = db
    .prepare("SELECT key_id FROM group_blackboard_digests WHERE scope_type = 'group' AND conversation_id = ? AND key_id LIKE 'S-%'")
    .all(conversationId) as Array<{ key_id?: string }>;
  const allGroupKeys = new Set<string>(rows.map((r) => String(r.key_id ?? '')).filter(Boolean));

  for (const patch of patches) {
    if (patch.op === 'ADD') {
      const keyId = patch.keyId ?? nextSimulatedKeyId(allGroupKeys);
      allGroupKeys.add(keyId);
      if (isCuratedGroupDigestKey(keyId)) activeMap.set(keyId, patch.content);
      continue;
    }
    if (patch.op === 'REVOKE') {
      activeMap.delete(patch.targetKeyId);
      continue;
    }
    activeMap.delete(patch.targetKeyId);
    const newKeyId = patch.newKeyId ?? nextSimulatedKeyId(allGroupKeys);
    allGroupKeys.add(newKeyId);
    if (isCuratedGroupDigestKey(newKeyId)) activeMap.set(newKeyId, patch.content);
  }

  let projectedBytes = 0;
  for (const [keyId, content] of activeMap) {
    if (isCuratedGroupDigestKey(keyId)) {
      projectedBytes += Buffer.byteLength(content, 'utf8');
    }
  }
  return projectedBytes;
}

export function assertGroupHardBudget(beforeBytes: number, projectedBytes: number): void {
  if (projectedBytes > GROUP_MEMORY_HARD_BYTES && projectedBytes > beforeBytes) {
    throw new Error(
      `[CURATION_BUDGET_EXCEEDED] Group active S-* memory hard limit exceeded (beforeBytes=${beforeBytes}, projectedBytes=${projectedBytes}, hardLimitBytes=${GROUP_MEMORY_HARD_BYTES}). Consolidate or REVOKE stale S-* digests before adding new content.`,
    );
  }
}

export function buildGroupBudgetWarnings(budget: CurationMemoryBudgetSummary): string[] | undefined {
  if (!budget.overSoftLimit) return undefined;
  return [
    `Group active S-* memory (${budget.activeBytes} B) exceeds soft budget (${budget.softLimitBytes} B). Consolidate redundant rules or extract reference tables to repo docs.`,
  ];
}

export function buildPartnerBudgetWarnings(budget: CurationMemoryBudgetSummary): string[] | undefined {
  if (!budget.overSoftLimit) return undefined;
  return [
    `Partner active memory (${budget.activeBytes} B) exceeds tail budget hint (${budget.softLimitBytes} B). Keep entries concise and revoke stale facts.`,
  ];
}
