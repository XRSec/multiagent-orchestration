/**
 * Purpose: Federation/v1 protocol Zod schemas, envelope message types, and portable invite token/URL codec.
 * Context: Shared wire contract between Host WS gateway, Peer WS client, REST routes, and Wave 15A routing.
 * Exports/Usage: Export schemas, message types, encodeFederationInvite, buildFederationInviteUrl, and decodeFederationInvite.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zod.
 */
import { z } from 'zod';

export const FEDERATION_PROTOCOL_VERSION = 'federation/v1' as const;
export const FEDERATION_INVITE_PREFIX = 'mbot-fed-v1:' as const;
export const FEDERATION_WS_PATH = '/api/federation/ws' as const;

export const CROSS_NODE_POLICIES = ['downgrade_to_ask', 'read_only_only', 'trust_peer'] as const;
export type CrossNodePolicy = (typeof CROSS_NODE_POLICIES)[number];
export const CrossNodePolicySchema = z.enum(CROSS_NODE_POLICIES);

export const FEDERATION_ROLES = ['host', 'peer'] as const;
export type FederationRole = (typeof FEDERATION_ROLES)[number];
export const FederationRoleSchema = z.enum(FEDERATION_ROLES);

export const MountedPartnerDescriptorSchema = z.object({
  partnerId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  avatar: z.string().nullable().optional(),
  avatarColor: z.string().nullable().optional(),
});
export type MountedPartnerDescriptor = z.infer<typeof MountedPartnerDescriptorSchema>;

export const FederationPeerSummarySchema = z.object({
  peerNodeId: z.string().min(1),
  displayName: z.string().min(1),
  nodeAlias: z.string().min(1),
  publicKeyPem: z.string().min(1),
  crossNodePolicy: CrossNodePolicySchema,
  status: z.enum(['active', 'kicked']),
  online: z.boolean().optional(),
  joinedAt: z.string().min(1),
  lastSeenAt: z.string().min(1),
});
export type FederationPeerSummary = z.infer<typeof FederationPeerSummarySchema>;

export const FederationMountedAgentSummarySchema = z.object({
  roomId: z.string().min(1),
  ownerNodeId: z.string().min(1),
  partnerId: z.string().min(1),
  partnerName: z.string().min(1),
  description: z.string().optional(),
  avatar: z.string().nullable().optional(),
  avatarColor: z.string().nullable().optional(),
  online: z.boolean().optional(),
  mountedAt: z.string().min(1),
});
export type FederationMountedAgentSummary = z.infer<typeof FederationMountedAgentSummarySchema>;

export const FederationSyncedMessageSchema = z.object({
  id: z.string().min(1),
  streamSeq: z.number().int().nonnegative(),
  conversationId: z.string().min(1),
  threadId: z.string().nullable(),
  senderKind: z.enum(['user', 'partner', 'system']),
  senderId: z.string().min(1),
  content: z.string(),
  mentions: z.array(z.string()),
  clientMsgId: z.string().optional(),
  createdAt: z.string().min(1),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type FederationSyncedMessage = z.infer<typeof FederationSyncedMessageSchema>;

export const FederationProcessSummarySchema = z.object({
  filesRead: z.array(z.string()).optional(),
  commandsRun: z.array(z.string()).optional(),
  label: z.string().optional(),
});
export type FederationProcessSummary = z.infer<typeof FederationProcessSummarySchema>;

const EnvelopeHeader = {
  protocol: z.literal(FEDERATION_PROTOCOL_VERSION),
  envelopeId: z.string().min(1),
  senderNodeId: z.string().min(1),
  sentAt: z.string().min(1),
  nonce: z.string().min(1),
  signature: z.string().min(1),
};

export const HelloEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('hello'),
  roomId: z.string().min(1),
  senderDisplayName: z.string().min(1),
  senderNodeAlias: z.string().min(1),
  publicKeyPem: z.string().min(1),
  inviteSecret: z.string().min(1).optional(),
  afterSeq: z.number().int().nonnegative().optional(),
  mountedPartners: z.array(MountedPartnerDescriptorSchema).optional(),
});

export const HelloAckEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('hello_ack'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  hostNodeId: z.string().min(1),
  hostDisplayName: z.string().min(1),
  hostNodeAlias: z.string().min(1),
  hostPublicKeyPem: z.string().min(1),
  roomTitle: z.string(),
  latestSeq: z.number().int().nonnegative(),
  crossNodePolicy: CrossNodePolicySchema,
});

export const RoomSnapshotEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('room_snapshot'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  latestSeq: z.number().int().nonnegative(),
  peers: z.array(FederationPeerSummarySchema),
  mountedAgents: z.array(FederationMountedAgentSummarySchema),
  messages: z.array(FederationSyncedMessageSchema),
});

export const SyncDeltaEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('sync_delta'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  latestSeq: z.number().int().nonnegative(),
  messages: z.array(FederationSyncedMessageSchema),
  peers: z.array(FederationPeerSummarySchema).optional(),
  mountedAgents: z.array(FederationMountedAgentSummarySchema).optional(),
});

export const MessageSubmitEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('message_submit'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  clientMsgId: z.string().min(1),
  senderDisplayName: z.string().min(1),
  senderNodeAlias: z.string().min(1),
  content: z.string().min(1),
  threadId: z.string().nullable().optional(),
  mentions: z.array(z.string()).optional(),
});

export const MessageBroadcastEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('message_broadcast'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  message: FederationSyncedMessageSchema,
});

export const PartnerMountEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('partner_mount'),
  roomId: z.string().min(1),
  partners: z.array(MountedPartnerDescriptorSchema),
});

export const PartnerUnmountEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('partner_unmount'),
  roomId: z.string().min(1),
  partnerIds: z.array(z.string().min(1)),
});

export const AgentWakeEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('agent_wake'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  dispatchId: z.string().min(1),
  targetPartnerId: z.string().min(1),
  callerNodeId: z.string().min(1),
  callerDisplayName: z.string().min(1),
  callerKind: z.enum(['human', 'agent']),
  promptText: z.string().min(1),
  threadId: z.string().nullable().optional(),
  hopCount: z.number().int().nonnegative(),
  historyContext: z.array(FederationSyncedMessageSchema).optional(),
});

export const AgentProgressEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('agent_progress'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  dispatchId: z.string().min(1),
  partnerId: z.string().min(1),
  status: z.enum(['running', 'streaming', 'completed', 'error']),
  textDelta: z.string().optional(),
  processSummary: FederationProcessSummarySchema.optional(),
});

export const AgentReplyEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('agent_reply'),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  dispatchId: z.string().min(1),
  partnerId: z.string().min(1),
  partnerName: z.string().min(1),
  content: z.string(),
  threadId: z.string().nullable().optional(),
  processSummary: FederationProcessSummarySchema.optional(),
  error: z.string().optional(),
});

export const PeerKickedEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('peer_kicked'),
  roomId: z.string().min(1),
  targetNodeId: z.string().min(1),
  reason: z.string().optional(),
});

export const PingEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('ping'),
  ts: z.number(),
});

export const PongEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('pong'),
  ts: z.number(),
});

export const ErrorEnvelopeSchema = z.object({
  ...EnvelopeHeader,
  type: z.literal('error'),
  code: z.string().min(1),
  message: z.string().min(1),
  refEnvelopeId: z.string().optional(),
});

export const FederationEnvelopeSchema = z.discriminatedUnion('type', [
  HelloEnvelopeSchema,
  HelloAckEnvelopeSchema,
  RoomSnapshotEnvelopeSchema,
  SyncDeltaEnvelopeSchema,
  MessageSubmitEnvelopeSchema,
  MessageBroadcastEnvelopeSchema,
  PartnerMountEnvelopeSchema,
  PartnerUnmountEnvelopeSchema,
  AgentWakeEnvelopeSchema,
  AgentProgressEnvelopeSchema,
  AgentReplyEnvelopeSchema,
  PeerKickedEnvelopeSchema,
  PingEnvelopeSchema,
  PongEnvelopeSchema,
  ErrorEnvelopeSchema,
]);

export type HelloEnvelope = z.infer<typeof HelloEnvelopeSchema>;
export type HelloAckEnvelope = z.infer<typeof HelloAckEnvelopeSchema>;
export type RoomSnapshotEnvelope = z.infer<typeof RoomSnapshotEnvelopeSchema>;
export type SyncDeltaEnvelope = z.infer<typeof SyncDeltaEnvelopeSchema>;
export type MessageSubmitEnvelope = z.infer<typeof MessageSubmitEnvelopeSchema>;
export type MessageBroadcastEnvelope = z.infer<typeof MessageBroadcastEnvelopeSchema>;
export type PartnerMountEnvelope = z.infer<typeof PartnerMountEnvelopeSchema>;
export type PartnerUnmountEnvelope = z.infer<typeof PartnerUnmountEnvelopeSchema>;
export type AgentWakeEnvelope = z.infer<typeof AgentWakeEnvelopeSchema>;
export type AgentProgressEnvelope = z.infer<typeof AgentProgressEnvelopeSchema>;
export type AgentReplyEnvelope = z.infer<typeof AgentReplyEnvelopeSchema>;
export type PeerKickedEnvelope = z.infer<typeof PeerKickedEnvelopeSchema>;
export type PingEnvelope = z.infer<typeof PingEnvelopeSchema>;
export type PongEnvelope = z.infer<typeof PongEnvelopeSchema>;
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
export type FederationEnvelope = z.infer<typeof FederationEnvelopeSchema>;

export const FederationInvitePayloadSchema = z.object({
  v: z.literal(1),
  roomId: z.string().min(1),
  conversationId: z.string().min(1),
  roomTitle: z.string(),
  hostUrl: z.string().url(),
  hostNodeId: z.string().min(1),
  hostDisplayName: z.string().min(1),
  hostPublicKeyPem: z.string().min(1),
  inviteSecret: z.string().min(1),
  expiresAt: z.string().min(1),
});
export type FederationInvitePayload = z.infer<typeof FederationInvitePayloadSchema>;

export function encodeFederationInvite(payload: FederationInvitePayload): string {
  const validated = FederationInvitePayloadSchema.parse(payload);
  const encoded = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url');
  return `${FEDERATION_INVITE_PREFIX}${encoded}`;
}

export function buildFederationInviteUrl(baseUrl: string, token: string): string {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, '');
  return `${normalizedBase}/?fedInvite=${encodeURIComponent(token)}`;
}

function extractInviteToken(rawTokenOrUrl: string): string {
  const trimmed = rawTokenOrUrl.trim();
  if (!trimmed) throw new Error('Federation invite input must be non-empty.');
  if (trimmed.startsWith(FEDERATION_INVITE_PREFIX)) return trimmed;
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('fedInvite=')) {
    const parsedUrl = trimmed.startsWith('?')
      ? new URL(`http://127.0.0.1/${trimmed}`)
      : new URL(trimmed, 'http://127.0.0.1');
    const paramToken = parsedUrl.searchParams.get('fedInvite')?.trim();
    if (!paramToken) throw new Error('URL does not contain a "fedInvite" query parameter.');
    return paramToken;
  }
  return trimmed;
}

export function decodeFederationInvite(rawTokenOrUrl: string): FederationInvitePayload {
  const token = extractInviteToken(rawTokenOrUrl);
  if (!token.startsWith(FEDERATION_INVITE_PREFIX)) {
    throw new Error(`Invalid federation invite token prefix; expected "${FEDERATION_INVITE_PREFIX}".`);
  }
  const body = token.slice(FEDERATION_INVITE_PREFIX.length);
  if (!body) throw new Error('Federation invite payload is empty.');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new Error('Federation invite payload is not valid base64url JSON.');
  }
  return FederationInvitePayloadSchema.parse(parsedJson);
}
