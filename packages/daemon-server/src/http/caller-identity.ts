/**
 * Purpose: Resolves HTTP caller identity from X-MBot-Caller-Kind / X-MBot-Caller-Id headers and request body overrides.
 * Context: Used by daemon-http-server.ts on conversation creation and message posting to stamp origin/caller metadata.
 * Exports/Usage: Export resolveCallerIdentityFromHeaders, applyCallerIdentityToCreateConversation, applyCallerIdentityToPostMessage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax) and ../contracts-mcp.ts.
 */
import type { IncomingHttpHeaders } from 'node:http';
import {
  ConversationOriginSchema,
  type CallerIdentity,
  type ConversationOrigin,
} from '../contracts-mcp.ts';

const MAX_CALLER_ID_LEN = 160;

export function readSingleHeader(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_CALLER_ID_LEN) : undefined;
}

export function defaultCallerIdForOrigin(kind: ConversationOrigin): string {
  if (kind === 'human') return 'user';
  if (kind === 'api') return 'api-client';
  if (kind === 'mcp') return 'mcp-client';
  return kind;
}

export function resolveCallerIdentityFromHeaders(
  headers: IncomingHttpHeaders,
  fallback: CallerIdentity = { kind: 'api', callerId: 'api-client' },
): CallerIdentity {
  const rawKind = readSingleHeader(headers['x-mbot-caller-kind'])?.toLowerCase();
  const parsedKind = rawKind ? ConversationOriginSchema.safeParse(rawKind) : undefined;
  const headerId = readSingleHeader(headers['x-mbot-caller-id']);
  if (parsedKind?.success) {
    return {
      kind: parsedKind.data,
      callerId: headerId ?? defaultCallerIdForOrigin(parsedKind.data),
    };
  }
  return {
    kind: fallback.kind,
    callerId: headerId ?? fallback.callerId,
  };
}

function asPlainRecord(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

function resolveBodyKindOverride(
  rawField: unknown,
  headerIdentity: CallerIdentity,
): { hasExplicitKind: boolean; kind: ConversationOrigin } {
  if (rawField === undefined) return { hasExplicitKind: false, kind: headerIdentity.kind };
  if (typeof rawField === 'string') {
    const parsed = ConversationOriginSchema.safeParse(rawField.trim().toLowerCase());
    if (parsed.success) return { hasExplicitKind: true, kind: parsed.data };
  }
  return { hasExplicitKind: true, kind: headerIdentity.kind };
}

export function applyCallerIdentityToCreateConversation(
  rawBody: unknown,
  headers: IncomingHttpHeaders,
): unknown {
  const body = asPlainRecord(rawBody);
  if (!body) return rawBody;
  const headerIdentity = resolveCallerIdentityFromHeaders(headers);
  const { hasExplicitKind, kind } = resolveBodyKindOverride(body.origin, headerIdentity);
  const origin = body.origin === undefined ? headerIdentity.kind : body.origin;
  const fallbackId =
    hasExplicitKind && kind !== headerIdentity.kind
      ? defaultCallerIdForOrigin(kind)
      : headerIdentity.callerId;
  const initiatorId = body.initiatorId === undefined ? fallbackId : body.initiatorId;
  return { ...body, origin, initiatorId };
}

export function applyCallerIdentityToPostMessage(
  body: Record<string, unknown>,
  headers: IncomingHttpHeaders,
): Record<string, unknown> {
  const headerIdentity = resolveCallerIdentityFromHeaders(headers);
  const { hasExplicitKind, kind } = resolveBodyKindOverride(body.callerKind, headerIdentity);
  const callerKind = body.callerKind === undefined ? headerIdentity.kind : body.callerKind;
  const fallbackId =
    hasExplicitKind && kind !== headerIdentity.kind
      ? defaultCallerIdForOrigin(kind)
      : headerIdentity.callerId;
  const callerId = body.callerId === undefined ? fallbackId : body.callerId;
  return { ...body, callerKind, callerId };
}
