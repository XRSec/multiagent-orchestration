/**
 * Purpose: Native AGY 1.5.28+ ACP session/fork, capability detection, messageId extraction, and model fallback detection.
 * Context: Implements Pillar 2 (latest & turn-level fork via _meta.air.fork.messageId) and Pillar 4 (model mismatch notice).
 * Exports/Usage: Export parseAgyForkCapabilities, detectAgyModelFallback, forkAgyAcpSession, extractAcpMessageId, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ./acp-stdio-transport.ts, and ./agy-auth-errors.ts.
 */
import type {
  AgyForkCapabilities,
  AgyModelFallbackNotice,
  ForkExternalSessionResult,
} from '../contracts.ts';
import type { AcpTransport } from './acp-stdio-transport.ts';
import { toAgyAuthError } from './agy-auth-errors.ts';
import {
  asRecord,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type AcpMcpServerEntry,
} from './agy-session-helpers.ts';

export const AGY_NATIVE_FORK_UNSUPPORTED_CODE = 'AGY_NATIVE_FORK_UNSUPPORTED';
const MIN_TURN_LEVEL_FORK_VERSION = [1, 5, 28] as const;

export interface ForkAgyAcpSessionInput {
  readonly transport: AcpTransport;
  readonly sourceExternalSessionId: string;
  readonly cwd: string;
  readonly mcpServers: readonly AcpMcpServerEntry[];
  readonly forkAtMessageId?: string;
  readonly requestedModelId?: string;
  readonly forkCapabilities?: AgyForkCapabilities;
  readonly requestFn?: <T>(method: string, params: unknown) => Promise<T>;
}

export interface ForkAgyAcpSessionOutcome {
  readonly result: ForkExternalSessionResult;
  readonly configOptions: AcpConfigOption[];
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseSemverTriple(version: string): readonly [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeastVersion(version: string | undefined, minTriple: readonly [number, number, number]): boolean {
  if (!version) return false;
  const parsed = parseSemverTriple(version);
  if (!parsed) return false;
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i]! > minTriple[i]!) return true;
    if (parsed[i]! < minTriple[i]!) return false;
  }
  return true;
}

function readForkCapabilityValue(initObj: Record<string, unknown>): unknown {
  const agentCaps = asRecord(initObj.agentCapabilities) ?? asRecord(initObj.agent_capabilities);
  const sessionCaps =
    asRecord(agentCaps?.sessionCapabilities) ??
    asRecord(agentCaps?.session_capabilities) ??
    asRecord(initObj.sessionCapabilities) ??
    asRecord(initObj.session_capabilities);
  return sessionCaps?.fork;
}

export function parseAgyForkCapabilities(initializeResult: unknown): AgyForkCapabilities {
  const initObj = asRecord(initializeResult);
  if (!initObj) return { supportsNativeFork: false, supportsTurnLevelFork: false };
  const forkCap = readForkCapabilityValue(initObj);
  const forkCapObj = asRecord(forkCap);
  const supportsNativeFork = forkCap === true || Boolean(forkCapObj);
  if (!supportsNativeFork) {
    return { supportsNativeFork: false, supportsTurnLevelFork: false };
  }
  const explicitTurnCap =
    forkCapObj?.turnLevel === true ||
    forkCapObj?.supportsTurnLevelFork === true ||
    forkCapObj?.messageId === true ||
    forkCapObj?.supportsMessageId === true;
  const agentInfo = asRecord(initObj.agentInfo) ?? asRecord(initObj.agent_info);
  const version = readTrimmedString(agentInfo?.version);
  const supportsTurnLevelFork = explicitTurnCap || isAtLeastVersion(version, MIN_TURN_LEVEL_FORK_VERSION);
  return { supportsNativeFork: true, supportsTurnLevelFork };
}

export function extractAcpMessageId(payload: unknown): string | undefined {
  const obj = asRecord(payload);
  if (!obj) return undefined;
  return (
    readTrimmedString(obj.messageId) ??
    readTrimmedString(obj.message_id) ??
    readTrimmedString(asRecord(obj.update)?.messageId) ??
    readTrimmedString(asRecord(obj.update)?.message_id)
  );
}

function readModelFromConfigOptions(rawConfigOptions: unknown): string | undefined {
  if (!Array.isArray(rawConfigOptions)) return undefined;
  for (const item of rawConfigOptions) {
    const opt = asRecord(item);
    if (!opt) continue;
    const id = readTrimmedString(opt.id)?.toLowerCase();
    const category = readTrimmedString(opt.category)?.toLowerCase();
    if (id !== 'model' && category !== 'model') continue;
    const value = readTrimmedString(opt.currentValue) ?? readTrimmedString(opt.value);
    if (value) return value;
  }
  return undefined;
}

export function extractResolvedModelId(rpcResult: unknown): string | undefined {
  const obj = asRecord(rpcResult);
  if (!obj) return undefined;
  const models = asRecord(obj.models);
  return (
    readTrimmedString(models?.currentModelId) ??
    readTrimmedString(models?.current_model_id) ??
    readTrimmedString(obj.currentModelId) ??
    readTrimmedString(obj.current_model_id) ??
    readTrimmedString(obj.modelId) ??
    readTrimmedString(obj.model_id) ??
    readModelFromConfigOptions(obj.configOptions)
  );
}

const AGY_EFFORT_SUFFIX_RE = /-(?:default|low|medium|high|max|minimal|none)$/i;

function normalizeAgyBaseModelId(modelId: string): string {
  return modelId.trim().toLowerCase().replace(AGY_EFFORT_SUFFIX_RE, '');
}

export function detectAgyModelFallback(
  requestedModelId: string | undefined,
  rpcResult: unknown,
): AgyModelFallbackNotice | undefined {
  const requested = readTrimmedString(requestedModelId);
  if (!requested) return undefined;
  const resolved = extractResolvedModelId(rpcResult);
  if (!resolved || normalizeAgyBaseModelId(resolved) === normalizeAgyBaseModelId(requested)) return undefined;
  const obj = asRecord(rpcResult);
  const reason =
    readTrimmedString(obj?.modelFallbackReason) ??
    readTrimmedString(obj?.fallbackReason) ??
    'Requested model unavailable; AGY resolved a fallback model';
  return { requestedModelId: requested, resolvedModelId: resolved, reason };
}

export function createNativeForkUnsupportedError(
  message = 'Native ACP session/fork is not supported by this AGY CLI session',
): Error & { code: string } {
  return Object.assign(new Error(message), { code: AGY_NATIVE_FORK_UNSUPPORTED_CODE });
}

function buildAgyForkParams(input: ForkAgyAcpSessionInput): {
  params: Record<string, unknown>;
  forkAtMessageId?: string;
} {
  if (input.forkCapabilities && !input.forkCapabilities.supportsNativeFork) {
    throw createNativeForkUnsupportedError();
  }
  const sourceSessionId = readTrimmedString(input.sourceExternalSessionId);
  if (!sourceSessionId) {
    throw new Error('session/fork requires a non-empty sourceExternalSessionId');
  }
  const forkAtMessageId = readTrimmedString(input.forkAtMessageId);
  const params: Record<string, unknown> = {
    sessionId: sourceSessionId,
    cwd: input.cwd,
    mcpServers: [...input.mcpServers],
    ...(forkAtMessageId ? { _meta: { air: { fork: { messageId: forkAtMessageId } } } } : {}),
  };
  return { params, forkAtMessageId };
}

function buildForkExternalSessionResult(
  rawResult: unknown,
  requestedModelId: string | undefined,
  externalSessionId: string,
  forkAtMessageId?: string,
): ForkExternalSessionResult {
  const resolvedModelId = extractResolvedModelId(rawResult);
  const modelFallbackNotice = detectAgyModelFallback(requestedModelId, rawResult);
  return {
    externalSessionId,
    mode: forkAtMessageId ? 'native-turn' : 'native-latest',
    ...(requestedModelId ? { requestedModelId } : {}),
    ...(resolvedModelId ? { resolvedModelId } : {}),
    ...(modelFallbackNotice ? { modelFallbackNotice } : {}),
  };
}

export async function forkAgyAcpSessionWithMeta(
  input: ForkAgyAcpSessionInput,
): Promise<ForkAgyAcpSessionOutcome> {
  const { params, forkAtMessageId } = buildAgyForkParams(input);
  let rawResult: unknown;
  try {
    rawResult = input.requestFn
      ? await input.requestFn('session/fork', params)
      : await input.transport.request('session/fork', params);
  } catch (err) {
    throw toAgyAuthError(err);
  }
  const resObj = asRecord(rawResult);
  const externalSessionId = readTrimmedString(resObj?.sessionId);
  if (!externalSessionId) {
    throw new Error('ACP session/fork response did not include a valid sessionId');
  }
  const result = buildForkExternalSessionResult(
    rawResult,
    readTrimmedString(input.requestedModelId),
    externalSessionId,
    forkAtMessageId,
  );
  return { result, configOptions: parseAcpConfigOptions(resObj?.configOptions) };
}

export async function forkAgyAcpSession(input: ForkAgyAcpSessionInput): Promise<ForkExternalSessionResult> {
  const { result } = await forkAgyAcpSessionWithMeta(input);
  return result;
}
