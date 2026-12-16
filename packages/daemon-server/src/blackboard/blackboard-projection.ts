/**
 * Purpose: Pure field-projection, preset filtering, and entry mapping utilities for Group Blackboard payloads.
 * Context: Powers filtered cross-session reads, distiller prompts, and rich .mbot/groups/<id>/blackboard.json projection.
 * Exports/Usage: Export MAX_DISK_DONE_AFFAIRS, trimDiskBlackboardAffairs, projectBlackboardPayload, buildProjectedEntry, and parseFieldsQueryParam.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import type { BlackboardEntryRecord, ProjectedBlackboardEntry } from './types.ts';
import type {
  BlackboardEntryPayload,
  BlackboardProjectionOptions,
  BlackboardProjectionPreset,
  GroupAffairsSnapshot,
} from './workflow-types.ts';

export const MAX_DISK_DONE_AFFAIRS = 20;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const PRESET_FIELDS: Readonly<Record<Exclude<BlackboardProjectionPreset, 'full'>, readonly string[]>> = {
  // Lean contract: projects only active affair buckets (inProgress, awaitingVerify, todo) and workflow.activeRun.
  // Excludes affairs.done and affairs.dropped to prevent linear token bloat; pass fields: ['affairs.done'] or preset: 'full' for history.
  affairs_only: [
    'conversationId',
    'leaseEpoch',
    'boardRevision',
    'updatedAt',
    'affairs.inProgress',
    'affairs.awaitingVerify',
    'affairs.todo',
    'workflow.activeRun',
  ],
  worker_brief: [
    'conversationId',
    'digests.workspace',
    'affairs.inProgress',
    'entries.entrySeq',
    'entries.topic',
    'entries.affairId',
    'entries.companionUnderstanding',
    'entries.touchedFiles',
  ],
  verifier_audit: [
    'conversationId',
    'digests.workspace',
    'affairs.inProgress',
    'affairs.awaitingVerify',
    'entries.entrySeq',
    'entries.topic',
    'entries.affairId',
    'entries.userRequest',
    'entries.touchedFiles',
  ],
  compact: [
    'conversationId',
    'leaseEpoch',
    'boardRevision',
    'updatedAt',
    'digests',
    'affairs.inProgress',
    'affairs.awaitingVerify',
    'affairs.todo',
    'workflow.activeRun',
    'entries.entrySeq',
    'entries.actorId',
    'entries.topic',
    'entries.summary',
    'entries.affairId',
    'entries.createdAt',
  ],
  distiller: [
    'conversationId',
    'leaseEpoch',
    'boardRevision',
    'digests',
    'affairs.inProgress',
    'affairs.awaitingVerify',
    'affairs.todo',
    'entries.entrySeq',
    'entries.actorId',
    'entries.topic',
    'entries.summary',
    'entries.fact',
    'entries.inferredIntent',
    'entries.affairId',
  ],
};

const PAYLOAD_LIFT_KEYS = ['userRequest', 'companionUnderstanding', 'botReply', 'workflow'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDotPath(pathStr: string): readonly string[] | undefined {
  const parts = pathStr
    .split('.')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return undefined;
  for (const part of parts) {
    if (UNSAFE_KEYS.has(part)) return undefined;
  }
  return parts;
}

function pickFromArray(
  src: readonly unknown[],
  existingDst: unknown,
  segments: readonly string[],
  idx: number,
): unknown[] {
  const prevArr = Array.isArray(existingDst) ? existingDst : undefined;
  return src.map((item, i) => {
    const prevItem = prevArr?.[i];
    if (isPlainObject(item)) {
      const picked = pickInto(item, prevItem, segments, idx);
      return picked !== undefined ? picked : isPlainObject(prevItem) ? prevItem : {};
    }
    return prevItem !== undefined ? prevItem : item;
  });
}

function pickFromObject(
  src: Record<string, unknown>,
  existingDst: unknown,
  segments: readonly string[],
  idx: number,
): Record<string, unknown> | undefined {
  const seg = segments[idx]!;
  if (!Object.prototype.hasOwnProperty.call(src, seg) || src[seg] === undefined) {
    return isPlainObject(existingDst) ? existingDst : undefined;
  }
  const outObj: Record<string, unknown> = isPlainObject(existingDst) ? { ...existingDst } : {};
  if (idx === segments.length - 1) {
    outObj[seg] = src[seg];
    return outObj;
  }
  const child = pickInto(src[seg], outObj[seg], segments, idx + 1);
  if (child === undefined) return isPlainObject(existingDst) ? existingDst : undefined;
  outObj[seg] = child;
  return outObj;
}

function pickInto(
  src: unknown,
  existingDst: unknown,
  segments: readonly string[],
  idx: number,
): unknown {
  if (idx >= segments.length) return src;
  if (Array.isArray(src)) return pickFromArray(src, existingDst, segments, idx);
  if (isPlainObject(src)) return pickFromObject(src, existingDst, segments, idx);
  return existingDst;
}

function omitPath(value: unknown, segments: readonly string[], idx: number): unknown {
  if (idx >= segments.length) return value;
  if (Array.isArray(value)) {
    return value.map((item) => omitPath(item, segments, idx));
  }
  if (!isPlainObject(value)) return value;
  const seg = segments[idx]!;
  if (!Object.prototype.hasOwnProperty.call(value, seg)) return value;
  if (idx === segments.length - 1) {
    const copy = { ...value };
    delete copy[seg];
    return copy;
  }
  const nextChild = omitPath(value[seg], segments, idx + 1);
  if (nextChild === value[seg]) return value;
  return { ...value, [seg]: nextChild };
}

function resolveIncludeFields(options?: BlackboardProjectionOptions): readonly string[] | undefined {
  if (options?.fields && options.fields.length > 0) return options.fields;
  const preset = options?.preset;
  if (preset && preset !== 'full') return PRESET_FIELDS[preset];
  return undefined;
}

export function projectBlackboardPayload<T extends Record<string, unknown>>(
  payload: T,
  options?: BlackboardProjectionOptions,
): Record<string, unknown> {
  const includeFields = resolveIncludeFields(options);
  let result: Record<string, unknown>;
  if (!includeFields) {
    result = { ...payload };
  } else {
    result = {};
    for (const rawPath of includeFields) {
      const segments = parseDotPath(rawPath);
      if (!segments) continue;
      const updated = pickInto(payload, result, segments, 0);
      if (isPlainObject(updated)) result = updated;
    }
  }
  const excludeFields = options?.excludeFields;
  if (!excludeFields || excludeFields.length === 0) return result;
  for (const rawPath of excludeFields) {
    const segments = parseDotPath(rawPath);
    if (!segments) continue;
    const updated = omitPath(result, segments, 0);
    if (isPlainObject(updated)) result = updated;
  }
  return result;
}

function copyOptionalPayloadFields(
  target: Record<string, unknown>,
  entry: BlackboardEntryRecord,
  payload: BlackboardEntryPayload | null,
): void {
  const topic = entry.topic ?? (payload ? payload.topic : undefined);
  if (topic != null) target.topic = topic;
  if (entry.affairId != null) target.affairId = entry.affairId;
  if (entry.subIndex !== undefined) target.subIndex = entry.subIndex;
  if (!payload) return;
  for (const key of PAYLOAD_LIFT_KEYS) {
    if (payload[key] !== undefined) target[key] = payload[key];
  }
}

export function buildProjectedEntry(
  entry: BlackboardEntryRecord & {
    readonly fact?: string | null;
    readonly inferredIntent?: string | null;
    readonly cwd?: string | null;
  },
): ProjectedBlackboardEntry {
  const payload = entry.payload ?? null;
  const cuIntent = payload?.companionUnderstanding?.inferredIntent ?? null;
  const base: Record<string, unknown> = {
    id: entry.id,
    conversationId: entry.conversationId,
    entrySeq: entry.entrySeq,
    actorId: entry.actorId,
    summary: entry.summary,
    fact: entry.fact ?? null,
    inferredIntent: entry.inferredIntent ?? cuIntent,
    rawMessageId: entry.rawMessageId,
    rawBytes: entry.rawBytes,
    touchedFiles: entry.touchedFiles,
    archived: entry.archived,
    createdAt: entry.createdAt,
  };
  if (entry.cwd !== undefined) base.cwd = entry.cwd;
  copyOptionalPayloadFields(base, entry, payload);
  return base as unknown as ProjectedBlackboardEntry;
}

export function trimDiskBlackboardAffairs(
  affairs: GroupAffairsSnapshot,
  maxDone = MAX_DISK_DONE_AFFAIRS,
): GroupAffairsSnapshot {
  const cap = Math.max(0, Math.floor(maxDone));
  if (affairs.done.length <= cap) return affairs;
  const sortedDone = [...affairs.done]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .slice(0, cap);
  return { ...affairs, done: sortedDone };
}

export function parseFieldsQueryParam(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  const fields = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return fields.length > 0 ? fields : undefined;
}
