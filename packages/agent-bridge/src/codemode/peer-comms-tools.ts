/**
 * Purpose: Session-bound codemode tools.* APIs for direct Partner<->Partner messaging and DM<->Group cross-domain dispatch.
 * Context: Empowers group leads and specialist partners to discover peers, consult teammates directly, and bridge DM & group conversations safely with depth limits (Track T139).
 * Exports/Usage: Export createCodemodePeerCommsTools, PeerCommsToolBridge, CodemodePeerCommsTools, and validated input types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

export const PEER_COMMS_UNAVAILABLE_CODE = '[MBOT_PEER_COMMS_UNAVAILABLE]';
export const PEER_COMMS_INVALID_INPUT_CODE = '[PEER_COMMS_INVALID_INPUT]';
export const DEFAULT_PEER_COMMS_TIMEOUT_MS = 30_000;
export const MAX_PEER_COMMS_TIMEOUT_MS = 120_000;

export type ListPeersScope = 'group' | 'all' | 'conversations';
export type PeerDeliveryMode = 'queue' | 'steer';

const VALID_SCOPES = new Set<ListPeersScope>(['group', 'all', 'conversations']);
const VALID_DELIVERY_MODES = new Set<PeerDeliveryMode>(['queue', 'steer']);

export interface ListPeersInput {
  readonly scope?: ListPeersScope;
  readonly includeArchived?: boolean;
}

export interface SendToPeerInput {
  readonly target: string;
  readonly message: string;
  readonly conversationId?: string;
  readonly threadId?: string | null;
  readonly deliveryMode?: PeerDeliveryMode;
  readonly replyExpected?: boolean;
}

export interface DispatchCrossConversationInput {
  readonly targetConversationId?: string;
  readonly targetPartnerId?: string;
  readonly message: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly threadId?: string | null;
  readonly deliveryMode?: PeerDeliveryMode;
  readonly waitForReply?: boolean;
  readonly timeoutMs?: number;
}

export interface PeerCommsToolBridge {
  listPeers(input?: ListPeersInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  sendToPeer(input: SendToPeerInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  dispatchCrossConversation(
    input: DispatchCrossConversationInput,
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface CodemodePeerCommsTools {
  list_peers(input?: ListPeersInput): Promise<Record<string, unknown>>;
  send_to_peer(input: SendToPeerInput): Promise<Record<string, unknown>>;
  dispatch_cross_conversation(input: DispatchCrossConversationInput): Promise<Record<string, unknown>>;
}

function requirePeerCommsBridge(bridge?: PeerCommsToolBridge): PeerCommsToolBridge {
  if (!bridge) {
    throw new Error(`${PEER_COMMS_UNAVAILABLE_CODE} Peer comms bridge is not configured for this session.`);
  }
  return bridge;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function normalizeOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "${field}" must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalDeliveryMode(value: unknown): PeerDeliveryMode | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !VALID_DELIVERY_MODES.has(value as PeerDeliveryMode)) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "deliveryMode" must be "queue" or "steer".`);
  }
  return value as PeerDeliveryMode;
}

function normalizeTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "timeoutMs" must be a positive number.`);
  }
  return Math.min(MAX_PEER_COMMS_TIMEOUT_MS, Math.max(1_000, Math.floor(value)));
}

function validateListPeersInput(raw?: ListPeersInput): ListPeersInput {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} list_peers input must be an object.`);
  }
  const scope = raw.scope;
  if (scope !== undefined && (typeof scope !== 'string' || !VALID_SCOPES.has(scope))) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "scope" must be "group", "all", or "conversations".`);
  }
  if (raw.includeArchived !== undefined && typeof raw.includeArchived !== 'boolean') {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "includeArchived" must be a boolean.`);
  }
  return {
    ...(scope !== undefined ? { scope } : {}),
    ...(raw.includeArchived !== undefined ? { includeArchived: raw.includeArchived } : {}),
  };
}

function validateSendToPeerInput(raw: SendToPeerInput): SendToPeerInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} send_to_peer input must be an object.`);
  }
  const target = requireNonEmptyString(raw.target, 'target');
  const message = requireNonEmptyString(raw.message, 'message');
  const conversationId = normalizeOptionalString(raw.conversationId, 'conversationId');
  const threadId = raw.threadId === null ? null : normalizeOptionalString(raw.threadId, 'threadId');
  const deliveryMode = normalizeOptionalDeliveryMode(raw.deliveryMode);
  if (raw.replyExpected !== undefined && typeof raw.replyExpected !== 'boolean') {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "replyExpected" must be a boolean.`);
  }
  return {
    target,
    message,
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(deliveryMode !== undefined ? { deliveryMode } : {}),
    ...(raw.replyExpected !== undefined ? { replyExpected: raw.replyExpected } : {}),
  };
}

function validateDispatchCrossConvInput(raw: DispatchCrossConversationInput): DispatchCrossConversationInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} dispatch_cross_conversation input must be an object.`);
  }
  const targetConversationId = normalizeOptionalString(raw.targetConversationId, 'targetConversationId');
  const targetPartnerId = normalizeOptionalString(raw.targetPartnerId, 'targetPartnerId');
  if (!targetConversationId && !targetPartnerId) {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} Provide "targetConversationId", "targetPartnerId", or both.`);
  }
  const message = requireNonEmptyString(raw.message, 'message');
  const title = normalizeOptionalString(raw.title, 'title');
  const cwd = normalizeOptionalString(raw.cwd, 'cwd');
  const threadId = raw.threadId === null ? null : normalizeOptionalString(raw.threadId, 'threadId');
  const deliveryMode = normalizeOptionalDeliveryMode(raw.deliveryMode);
  if (raw.waitForReply !== undefined && typeof raw.waitForReply !== 'boolean') {
    throw new Error(`${PEER_COMMS_INVALID_INPUT_CODE} "waitForReply" must be a boolean.`);
  }
  const timeoutMs = normalizeTimeoutMs(raw.timeoutMs);
  return {
    ...(targetConversationId !== undefined ? { targetConversationId } : {}),
    ...(targetPartnerId !== undefined ? { targetPartnerId } : {}),
    message,
    ...(title !== undefined ? { title } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(deliveryMode !== undefined ? { deliveryMode } : {}),
    ...(raw.waitForReply !== undefined ? { waitForReply: raw.waitForReply } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function createCodemodePeerCommsTools(bridge?: PeerCommsToolBridge): CodemodePeerCommsTools {
  return {
    async list_peers(input) {
      return requirePeerCommsBridge(bridge).listPeers(validateListPeersInput(input));
    },
    async send_to_peer(input) {
      return requirePeerCommsBridge(bridge).sendToPeer(validateSendToPeerInput(input));
    },
    async dispatch_cross_conversation(input) {
      return requirePeerCommsBridge(bridge).dispatchCrossConversation(validateDispatchCrossConvInput(input));
    },
  };
}
