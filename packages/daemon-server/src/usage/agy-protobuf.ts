/**
 * Purpose: Minimal zero-dependency protobuf wire-format decoder and model-ID mapping for Antigravity conversation DBs.
 * Context: Mirrors T3 Code's antigravityUsageReader.ts field schema for gen_metadata, steps, and trajectory_metadata_blob.
 * Exports/Usage: Import decodeProtoFields, extractAgyMetadata, decodeTrajectoryTimestamp, AGY_MODEL_IDS, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export type ProtoFieldValue = number | bigint | Uint8Array;
export type ProtoFields = Map<number, ProtoFieldValue[]>;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
export const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
export const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
export const CHECKPOINT_STEP_TYPE = 23;
export const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
export const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
export const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
export const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
export const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);
export const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2]);

export const AGY_MODEL_IDS: Readonly<Record<number, string>> = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1016: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1047: 'gemini-3-flash-preview',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1084: 'gemini-3-flash-preview',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1402: 'claude-opus-5-5',
  1417: 'gemini-4-argon',
  1418: 'gemini-4-argon',
  1419: 'gemini-4-argon',
  1427: 'gemini-4-carbon',
  1437: 'gemini-4-carbon',
  1525: 'gemini-4-hydrogen',
  1526: 'gemini-4-hydrogen',
  1527: 'gemini-4-hydrogen',
  1532: 'gemini-4-neon',
  1533: 'gemini-4-neon',
  1537: 'gemini-pro-orchestrator-neon',
  1667: 'gemini-pro-orchestrator',
  1669: 'gemini-4-hydrogen-orchestrator',
  1681: 'gemini-pro-orchestrator-argon',
};

interface Cursor {
  offset: number;
}

function readVarint(bytes: Uint8Array, cursor: Cursor): number | bigint {
  const first = bytes[cursor.offset++];
  if (first === undefined) throw new Error('Invalid protobuf varint');
  if (first < 128) return first;
  let value = BigInt(first & 127);
  for (let shift = 7n; shift < 70n; shift += 7n) {
    const byte = bytes[cursor.offset++];
    if (byte === undefined || (shift === 63n && byte > 1)) {
      throw new Error('Invalid protobuf varint');
    }
    value |= BigInt(byte & 127) << shift;
    if (byte < 128) {
      return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
    }
  }
  throw new Error('Invalid protobuf varint');
}

function wireLength(bytes: Uint8Array, cursor: Cursor, wire: number): number {
  if (wire === 1) return 8;
  if (wire === 5) return 4;
  const len = readVarint(bytes, cursor);
  if (typeof len !== 'number' || len < 0) throw new Error('Invalid protobuf field length');
  return len;
}

function readWireValue(
  bytes: Uint8Array,
  cursor: Cursor,
  wire: number,
  keepField: boolean,
): ProtoFieldValue | undefined {
  if (wire === 0) return readVarint(bytes, cursor);
  if (wire !== 1 && wire !== 2 && wire !== 5) throw new Error('Unsupported protobuf wire type');
  const length = wireLength(bytes, cursor, wire);
  if (length > bytes.length - cursor.offset) throw new Error('Truncated protobuf field');
  const start = cursor.offset;
  cursor.offset += length;
  return wire === 2 && keepField ? bytes.subarray(start, start + length) : undefined;
}

export function decodeProtoFields(bytes: Uint8Array, wanted?: ReadonlySet<number>): ProtoFields {
  const cursor: Cursor = { offset: 0 };
  const result: ProtoFields = new Map();
  while (cursor.offset < bytes.length) {
    const tag = readVarint(bytes, cursor);
    if (typeof tag !== 'number') throw new Error('Invalid protobuf field tag');
    const fieldNumber = Math.floor(tag / 8);
    const wire = tag % 8;
    if (fieldNumber === 0) throw new Error('Invalid protobuf field number');
    const keepField = wanted === undefined || wanted.has(fieldNumber);
    const value = readWireValue(bytes, cursor, wire, keepField);
    if (!keepField || value === undefined) continue;
    const existing = result.get(fieldNumber);
    if (existing === undefined) result.set(fieldNumber, [value]);
    else existing.push(value);
  }
  return result;
}

export function protoNumberAt(fields: ProtoFields, key: number): number {
  const entry = fields.get(key)?.[0];
  return typeof entry === 'number' && Number.isFinite(entry) ? entry : 0;
}

export function protoBytesAt(fields: ProtoFields, key: number): Uint8Array | undefined {
  const entry = fields.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
}

export function protoNested(fields: ProtoFields, key: number, wanted?: ReadonlySet<number>): ProtoFields {
  const bytes = protoBytesAt(fields, key);
  return bytes === undefined ? new Map() : decodeProtoFields(bytes, wanted);
}

export function protoTextAt(fields: ProtoFields, key: number): string {
  const bytes = protoBytesAt(fields, key);
  return bytes === undefined ? '' : utf8Decoder.decode(bytes).trim();
}

export function protoTimestampMs(fields: ProtoFields): number | null {
  const seconds = protoNumberAt(fields, 1);
  if (seconds <= 0) return null;
  return seconds * 1000 + Math.floor(protoNumberAt(fields, 2) / 1_000_000);
}

export function normalizeAgyModelName(raw: string): string {
  if (!raw) return '';
  const normalized = raw
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)\s*$/, '-$1')
    .replace(/\s+/g, '-');
  if (normalized.startsWith('claude-')) {
    return normalized
      .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1')
      .replaceAll('.', '-');
  }
  return normalized;
}

export function isConcreteAgyModel(model: string): boolean {
  return (
    /^(?:gemini-(?:\d|helium\b)|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

export function resolveAgyRateModel(model: string): string {
  if (/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)) return 'gemini-3.5-flash';
  if (model === 'gemini-3.7-flash-safety-le') return 'gemini-3.7-flash';
  if (model === 'gemini-pro-orchestrator-neon') return 'gemini-4-neon';
  if (model === 'gemini-pro-orchestrator-argon' || model === 'gemini-pro-orchestrator-g1-pro') return 'gemini-4-argon';
  if (model === 'gemini-pro-orchestrator') return 'gemini-4-carbon';
  let base = model.replace(
    /-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/,
    '',
  );
  if (base.startsWith('gemini-')) {
    base = base.replace(/-[bh]$/, '');
  }
  return base === 'gemini-3-flash' ? 'gemini-3-flash-preview' : base;
}

export function normalizeAgyStepType(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.toUpperCase() === 'CHECKPOINT') return CHECKPOINT_STEP_TYPE;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return undefined;
}

export function isAgyCheckpointStepType(stepType: unknown): boolean {
  return normalizeAgyStepType(stepType) === CHECKPOINT_STEP_TYPE;
}

export interface DecodedAgyMetadata {
  readonly model: string;
  readonly modelId: number;
  readonly timestampMs: number | null;
  readonly usages: readonly ProtoFields[];
  readonly stepType?: number;
  readonly isCheckpoint?: boolean;
}

function extractRetryUsages(data: ProtoFields, retryField: number): ProtoFields[] {
  const result: ProtoFields[] = [];
  for (const retry of data.get(retryField) ?? []) {
    if (!(retry instanceof Uint8Array)) continue;
    const retryUsage = protoBytesAt(decodeProtoFields(retry, RETRY_FIELDS), 2);
    if (retryUsage) result.push(decodeProtoFields(retryUsage.slice(), USAGE_FIELDS));
  }
  return result;
}

function resolveMetadataModelName(modelMsg: ProtoFields, isStep: boolean): string {
  const primaryField = isStep ? 12 : 19;
  const secondaryField = isStep ? 8 : 21;
  const names = [protoTextAt(modelMsg, primaryField), protoTextAt(modelMsg, secondaryField)].map(normalizeAgyModelName);
  return names.find(isConcreteAgyModel) ?? names.find((name) => name.length > 0 && !/^model[_-]/.test(name)) ?? '';
}

function resolveMetadataTimestamp(data: ProtoFields, isStep: boolean): number | null {
  if (isStep) {
    return protoTimestampMs(protoNested(data, 8, TIMESTAMP_FIELDS)) ?? protoTimestampMs(protoNested(data, 1, TIMESTAMP_FIELDS));
  }
  return protoTimestampMs(protoNested(protoNested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS));
}

interface MetadataLayout {
  readonly rootFields: ReadonlySet<number>;
  readonly usageField: number;
  readonly retryField: number;
  readonly modelIdField: number;
}

const STEP_LAYOUT: MetadataLayout = { rootFields: STEP_FIELDS, usageField: 9, retryField: 28, modelIdField: 1 };
const GEN_LAYOUT: MetadataLayout = { rootFields: ROOT_FIELDS, usageField: 4, retryField: 17, modelIdField: 3 };

export function extractAgyMetadata(
  bytes: Uint8Array,
  isStep: boolean,
  options?: { readonly stepType?: unknown },
): DecodedAgyMetadata {
  const layout = isStep ? STEP_LAYOUT : GEN_LAYOUT;
  const root = decodeProtoFields(bytes, layout.rootFields);
  if (!isStep && protoBytesAt(root, 1) === undefined) {
    throw new Error('Missing Antigravity generation metadata');
  }
  const data = isStep ? root : protoNested(root, 1, GEN_FIELDS);
  const modelMsg = isStep ? protoNested(data, 24, STEP_MODEL_FIELDS) : data;
  const primaryBytes = protoBytesAt(data, layout.usageField);
  const primaryUsage = primaryBytes ? decodeProtoFields(primaryBytes.slice(), USAGE_FIELDS) : undefined;
  const usages = [...(primaryUsage ? [primaryUsage] : []), ...extractRetryUsages(data, layout.retryField)];
  const rawModelId = protoNumberAt(modelMsg, layout.modelIdField);
  const modelId = rawModelId > 0 ? rawModelId : primaryUsage ? protoNumberAt(primaryUsage, 1) : 0;
  const stepType = isStep ? normalizeAgyStepType(options?.stepType) : undefined;
  const isCheckpoint = isStep && stepType === CHECKPOINT_STEP_TYPE ? true : undefined;

  return {
    model: resolveMetadataModelName(modelMsg, isStep),
    modelId,
    timestampMs: resolveMetadataTimestamp(data, isStep),
    usages,
    ...(stepType !== undefined ? { stepType } : {}),
    ...(isCheckpoint ? { isCheckpoint } : {}),
  };
}

export function decodeTrajectoryTimestamp(bytes: Uint8Array): number | null {
  const root = decodeProtoFields(bytes, TRAJECTORY_FIELDS);
  return protoTimestampMs(protoNested(root, 2, TIMESTAMP_FIELDS));
}
