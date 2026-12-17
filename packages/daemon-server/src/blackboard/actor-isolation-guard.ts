/**
 * Purpose: Federated message actor attribution and deterministic isolation guards for distillation, personal memory, and prediction.
 * Context: Enforces Track T165 (A-116) separation between shared group task context (S/W/A) and local-host-only personal state (U/G, Y vs X_env).
 * Exports/Usage: Export MessageActorAttribution, extractMessageActorAttribution, formatActorAttributionLabel, filterDigestPatchesForActorIsolation, sanitizers, and prompt helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./companion-distiller-prompts.ts, and ./types.ts.
 */
import type { ParsedCompanionOutput } from './companion-distiller-prompts.ts';
import type { Beat2DistilledItem } from './companion-multi-item.ts';
import type { DigestPatch } from './types.ts';

export interface MessageActorAttribution {
  readonly actorId: string;
  readonly actorKind: 'human' | 'agent';
  readonly nodeId: string;
  readonly displayName: string;
  readonly nodeAlias?: string;
  readonly isLocalHost: boolean;
}

export interface ActorAttributionFallback {
  readonly senderKind?: string;
  readonly senderId?: string;
  readonly localNodeId?: string;
  readonly localDisplayName?: string;
}

const HOST_ONLY_INTENT_TAG_RE = /^(?:预测下步|隐含偏好)\s*[:：]/; // i18n-ignore
const HOST_ONLY_INTENT_ANYWHERE_RE = /(?:预测下步|隐含偏好)\s*[:：]/; // i18n-ignore
const PERSONAL_PREFIXES = ['U', 'G'] as const;
const SHARED_PREFIXES = ['S', 'W'] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveActorKind(rawKind: unknown, fallbackSenderKind?: string): 'human' | 'agent' {
  const normalized = readNonEmptyString(rawKind)?.toLowerCase() ?? fallbackSenderKind?.trim().toLowerCase();
  return normalized === 'agent' || normalized === 'partner' ? 'agent' : 'human';
}

function resolveIsLocalHost(rawIsLocal: unknown, nodeId: string, localNodeId?: string): boolean {
  if (typeof rawIsLocal === 'boolean') return rawIsLocal;
  const cleanLocalNodeId = readNonEmptyString(localNodeId);
  if (cleanLocalNodeId && nodeId !== 'local') {
    return nodeId === cleanLocalNodeId;
  }
  return true;
}

export function extractMessageActorAttribution(
  meta?: Record<string, unknown> | null,
  fallback?: ActorAttributionFallback,
): MessageActorAttribution {
  const rawActor = isPlainRecord(meta) && isPlainRecord(meta.actor) ? meta.actor : undefined;
  const actorKind = resolveActorKind(rawActor?.actorKind, fallback?.senderKind);
  const fallbackNodeId = readNonEmptyString(fallback?.localNodeId) ?? 'local';
  const nodeId = readNonEmptyString(rawActor?.nodeId) ?? fallbackNodeId;
  const nodeAlias = readNonEmptyString(rawActor?.nodeAlias);
  const fallbackName = actorKind === 'agent'
    ? (readNonEmptyString(fallback?.senderId) ?? 'Agent')
    : (readNonEmptyString(fallback?.localDisplayName) ?? readNonEmptyString(fallback?.senderId) ?? 'Host');
  const displayName = readNonEmptyString(rawActor?.displayName)
    ?? readNonEmptyString(rawActor?.name)
    ?? fallbackName;
  const actorId = readNonEmptyString(rawActor?.actorId)
    ?? readNonEmptyString(fallback?.senderId)
    ?? `${actorKind}:${nodeId}`;
  const isLocalHost = rawActor
    ? resolveIsLocalHost(rawActor.isLocalHost, nodeId, fallback?.localNodeId)
    : true;
  return {
    actorId,
    actorKind,
    nodeId,
    displayName,
    ...(nodeAlias ? { nodeAlias } : {}),
    isLocalHost,
  };
}

export function formatActorAttributionLabel(actor: MessageActorAttribution): string {
  if (actor.actorKind === 'agent') {
    const name = actor.displayName.trim() || actor.actorId.trim() || 'Agent';
    const nodeTag = actor.nodeAlias?.trim() || actor.nodeId.trim() || 'local';
    return `[Agent · ${name}@${nodeTag}]`;
  }
  const name = actor.displayName.trim() || actor.actorId.trim() || (actor.isLocalHost ? 'Host' : 'Peer');
  return actor.isLocalHost ? `[Host · ${name}]` : `[Peer · ${name}]`;
}

function hasKeyPrefix(value: string | undefined, prefixes: readonly string[]): boolean {
  if (!value) return false;
  const upper = value.trim().toUpperCase();
  return prefixes.some((prefix) => upper === prefix || upper.startsWith(`${prefix}-`));
}

function collectPatchKeyCandidates(patch: DigestPatch): readonly (string | undefined)[] {
  if (patch.op === 'ADD') return [patch.keyId, patch.prefix];
  if (patch.op === 'SUPERSEDE') return [patch.targetKeyId, patch.newKeyId];
  return [patch.targetKeyId];
}

export function isPersonalDigestPatch(patch: DigestPatch): boolean {
  const keys = collectPatchKeyCandidates(patch);
  if (keys.some((key) => hasKeyPrefix(key, PERSONAL_PREFIXES))) return true;
  if (keys.some((key) => hasKeyPrefix(key, SHARED_PREFIXES))) return false;
  return patch.scopeType === 'global';
}

export function filterDigestPatchesForActorIsolation(
  patches: readonly DigestPatch[] | undefined,
  isLocalHost: boolean,
): { readonly allowed: DigestPatch[]; readonly blockedCount: number } {
  if (!patches || patches.length === 0) return { allowed: [], blockedCount: 0 };
  if (isLocalHost) return { allowed: [...patches], blockedCount: 0 };
  const allowed: DigestPatch[] = [];
  let blockedCount = 0;
  for (const patch of patches) {
    if (isPersonalDigestPatch(patch)) blockedCount += 1;
    else allowed.push(patch);
  }
  return { allowed, blockedCount };
}

export function stripHostPredictionFromInferredIntent(
  inferredIntent: string,
  isLocalHost: boolean,
): string {
  if (isLocalHost) return inferredIntent;
  const trimmed = inferredIntent.trim();
  if (!trimmed) return '';
  return trimmed
    .split(/\s*\|\s*/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !HOST_ONLY_INTENT_TAG_RE.test(segment))
    .join(' | ');
}

function sanitizeBeat2Items(
  items: readonly Beat2DistilledItem[] | undefined,
): Beat2DistilledItem[] | undefined {
  if (!items || items.length === 0) return items ? [] : undefined;
  return items.map((item) => (
    item.inferredIntent !== undefined
      ? { ...item, inferredIntent: stripHostPredictionFromInferredIntent(item.inferredIntent, false) }
      : item
  ));
}

export function sanitizeBeat2PayloadForActorIsolation(
  parsed: ParsedCompanionOutput,
  actor?: MessageActorAttribution,
): ParsedCompanionOutput {
  if (!actor || actor.isLocalHost) return parsed;
  const inferredIntent = stripHostPredictionFromInferredIntent(parsed.inferredIntent, false);
  const { allowed } = filterDigestPatchesForActorIsolation(parsed.digestPatches, false);
  const items = sanitizeBeat2Items(parsed.items);
  const { digestPatches: _droppedPatches, ...rest } = parsed;
  return {
    ...rest,
    inferredIntent,
    ...(allowed.length > 0 ? { digestPatches: allowed } : {}),
    ...(items ? { items } : {}),
  };
}

export function sanitizeBeat1ForActorIsolation(
  parsed: ParsedCompanionOutput,
  actor?: MessageActorAttribution,
): ParsedCompanionOutput {
  if (!actor || actor.isLocalHost) return parsed;
  const inferredIntent = stripHostPredictionFromInferredIntent(parsed.inferredIntent, false);
  const brief = parsed.brief !== undefined && HOST_ONLY_INTENT_ANYWHERE_RE.test(parsed.brief)
    ? stripHostPredictionFromInferredIntent(parsed.brief, false)
    : parsed.brief;
  return {
    ...parsed,
    inferredIntent,
    ...(brief !== undefined ? { brief } : {}),
  };
}

export function buildActorIsolationPromptAddendum(actor?: MessageActorAttribution): string | undefined {
  if (!actor) return undefined;
  const label = formatActorAttributionLabel(actor);
  if (actor.isLocalHost) {
    return [
      `Speaker attribution: ${label} (role=local_host_target_Y, node=${actor.nodeId}).`,
      'Isolation rule: Local host turns may update shared S-*/W-*/A-* AND personal U-*/G-* digests; `预测下步` targets this local host (Y).', // i18n-ignore
    ].join('\n');
  }
  return [
    `Speaker attribution: ${label} (role=remote_stimulus_X_env, node=${actor.nodeId}).`,
    'STRICT ISOLATION: Remote peer/agent turn is external stimulus X_env, NOT local host Y.',
    '- Preserve explicit speaker attribution in shared S-*/W-*/A-* group context.',
    '- FORBIDDEN: Do NOT emit U-* or G-* digest patches, `隐含偏好`, or `预测下步` host speculation from this turn.', // i18n-ignore
  ].join('\n');
}

export function formatPerceivedIntentForActor(
  rawIntent: string,
  actor?: MessageActorAttribution,
): string {
  const trimmed = rawIntent.trim();
  if (!actor || actor.isLocalHost) return trimmed;
  if (!trimmed) return '';
  const stripped = stripHostPredictionFromInferredIntent(trimmed, false);
  const label = formatActorAttributionLabel(actor);
  if (!stripped) return `stimulus=${label} (X_env)`;
  if (stripped.startsWith(`stimulus=${label}`)) return stripped;
  return `stimulus=${label} ${stripped}`;
}
