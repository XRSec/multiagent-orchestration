/**
 * Purpose: Frozen Track T73 notification domain, REST input, and live SSE stream contracts for @multiagent/daemon-server.
 * Context: Centralizes all notification schemas outside contracts.ts to keep files <= 500 lines and mirror web-ui types.
 * Exports/Usage: Re-exported via './contracts.ts'; defines NOTIFICATION_KINDS, NotificationRecord, PublishNotificationInputSchema, and DaemonNotificationsFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and zod.
 */
import { z } from 'zod';

export const NOTIFICATION_KINDS = [
  'partner_reply',
  'permission_request',
  'turn_error',
  'routine',
  'system',
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
export const NotificationKindSchema = z.enum(NOTIFICATION_KINDS);

export interface NotificationRecord {
  readonly id: string;
  readonly kind: NotificationKind;
  readonly title: string;
  readonly body: string;
  readonly conversationId?: string;
  readonly threadId?: string | null;
  readonly messageId?: string;
  readonly partnerId?: string;
  readonly deepLink?: string;
  readonly createdAt: string;
}

export const PublishNotificationInputSchema = z.object({
  kind: NotificationKindSchema.optional(),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(400),
  conversationId: z.string().trim().min(1).optional(),
  threadId: z.string().trim().min(1).nullable().optional(),
  messageId: z.string().trim().min(1).optional(),
  partnerId: z.string().trim().min(1).optional(),
  dedupeKey: z.string().trim().min(1).max(200).optional(),
});

export type PublishNotificationInput = z.input<typeof PublishNotificationInputSchema>;

export interface PublishNotificationResult {
  readonly published: boolean;
  readonly notification: NotificationRecord | null;
}

export interface NotificationStreamPayload {
  readonly type: 'notification';
  readonly notification: NotificationRecord;
}

export interface DaemonNotificationsFacade {
  publishNotification?(input: PublishNotificationInput): PublishNotificationResult;
}
