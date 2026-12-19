/**
 * Purpose: Frozen Track T73 notification wire contracts for @multiagent/web-ui.
 * Context: Mirrors @multiagent/daemon-server/src/contracts-notifications.ts cleanly with zero runtime dependencies.
 * Exports/Usage: Re-exported via './index.ts'; defines NOTIFICATION_KINDS, NotificationKind, NotificationRecord, and NotificationStreamPayload.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */

export const NOTIFICATION_KINDS = [
  'partner_reply',
  'permission_request',
  'turn_error',
  'routine',
  'system',
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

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

export interface NotificationStreamPayload {
  readonly type: 'notification';
  readonly notification: NotificationRecord;
}

export interface PublishNotificationResult {
  readonly published: boolean;
  readonly notification: NotificationRecord | null;
}
