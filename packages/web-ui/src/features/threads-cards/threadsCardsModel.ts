/**
 * Purpose: Pure selectors, permission option mappers, and status metadata for threads-cards components.
 * Context: Keeps React components concise and testable without DOM or store mutations.
 * Exports/Usage: Export partner label, permission option/status helpers, and handoff sorting/metadata utilities.
 * Prerequisites: ../../types/index.ts.
 */
import type { BadgeTone } from '../../components/ui/index.ts';
import { formatLocaleTime, i18n } from '../../i18n/index.ts';
import type {
  ConversationRecord,
  MessageDeliveryMode,
  PermissionOption,
  PermissionTicketRecord,
  RegisteredPartnerRecord,
  SenderKind,
  TaskHandoffRecord,
  TaskHandoffStatus,
  WakeKind,
} from '../../types/index.ts';

export interface LocalPermissionResolution {
  status: 'selected' | 'cancelled';
  selectedOptionId?: string;
}

export interface PermissionButtonSpec {
  key: string;
  label: string;
  variant: 'cta' | 'secondary' | 'danger';
  optionId?: string;
  cancelled?: boolean;
}

export interface StatusDisplayMeta {
  label: string;
  tone: BadgeTone;
}

const REJECT_PATTERN = /deny|reject|cancel|decline|block|refuse|拒绝|取消/i; // i18n-ignore
const ALLOW_PATTERN = /allow|approve|accept|permit|once|always|同意|允许/i; // i18n-ignore

export const HANDOFF_STATUS_META: Record<TaskHandoffStatus, StatusDisplayMeta> = {
  get queued(): StatusDisplayMeta { return { label: i18n.t('chat:threads.handoffStatus.queued'), tone: 'neutral' }; },
  get running(): StatusDisplayMeta { return { label: i18n.t('chat:threads.handoffStatus.running'), tone: 'thinking' }; },
  get steered(): StatusDisplayMeta { return { label: i18n.t('chat:threads.handoffStatus.steered'), tone: 'info' }; },
  get completed(): StatusDisplayMeta { return { label: i18n.t('chat:threads.handoffStatus.completed'), tone: 'ok' }; },
  get failed(): StatusDisplayMeta { return { label: i18n.t('chat:threads.handoffStatus.failed'), tone: 'danger' }; },
  get cancelled(): StatusDisplayMeta { return { label: i18n.t('chat:threads.handoffStatus.cancelled'), tone: 'outline' }; },
};

export const WAKE_KIND_LABELS: Record<WakeKind, string> = {
  get resumed(): string { return i18n.t('chat:threads.wakeKind.resumed'); },
  get 'already-active'(): string { return i18n.t('chat:threads.wakeKind.already-active'); },
  get queued(): string { return i18n.t('chat:threads.wakeKind.queued'); },
  get steered(): string { return i18n.t('chat:threads.wakeKind.steered'); },
};

export const DELIVERY_MODE_LABELS: Record<MessageDeliveryMode, string> = {
  get queue(): string { return i18n.t('chat:threads.deliveryMode.queue'); },
  get steer(): string { return i18n.t('chat:threads.deliveryMode.steer'); },
};

const TERMINAL_HANDOFF_STATUSES = new Set<TaskHandoffStatus>(['completed', 'failed', 'cancelled']);

export function resolvePartnerLabel(
  partnerId: string,
  partners: readonly RegisteredPartnerRecord[],
  explicitName?: string,
): string {
  if (explicitName && explicitName.trim().length > 0) return explicitName.trim();
  const found = partners.find((p) => p.partnerId === partnerId);
  return found?.name?.trim() || i18n.t('chat:askQuestion.partnerFallback');
}

export function resolveSenderLabel(
  senderKind: SenderKind,
  senderId: string,
  partners: readonly RegisteredPartnerRecord[],
): string {
  if (senderKind === 'user') return i18n.t('chat:threads.sender.me');
  if (senderKind === 'system') return i18n.t('chat:threads.sender.system');
  return resolvePartnerLabel(senderId, partners);
}

export function isRejectOption(option: PermissionOption): boolean {
  const hay = `${option.kind ?? ''} ${option.optionId} ${option.name}`;
  return REJECT_PATTERN.test(hay);
}

export function isAllowOption(option: PermissionOption): boolean {
  const hay = `${option.kind ?? ''} ${option.optionId} ${option.name}`;
  return ALLOW_PATTERN.test(hay);
}

export function buildPermissionActionPlan(options: readonly PermissionOption[]): PermissionButtonSpec[] {
  if (options.length === 0) {
    return [
      { key: '__allow__', label: 'Allow', variant: 'cta', optionId: 'allow' },
      { key: '__deny__', label: 'Deny', variant: 'danger', cancelled: true },
    ];
  }

  const specs: PermissionButtonSpec[] = options.map((opt, idx) => {
    const reject = isRejectOption(opt);
    const allow = isAllowOption(opt) || (!reject && idx === 0);
    return {
      key: opt.optionId,
      label: opt.name,
      variant: reject ? 'danger' : allow ? 'cta' : 'secondary',
      optionId: opt.optionId,
    };
  });

  if (!options.some(isRejectOption)) {
    specs.push({ key: '__deny__', label: 'Deny', variant: 'danger', cancelled: true });
  }
  return specs;
}

export function resolvePermissionStatusMeta(
  ticket: PermissionTicketRecord,
  localResolution?: LocalPermissionResolution | null,
): StatusDisplayMeta & { resolved: boolean } {
  const effectiveStatus = localResolution ? localResolution.status : ticket.status;
  const effectiveOptionId = localResolution ? localResolution.selectedOptionId : ticket.selectedOptionId;

  if (effectiveStatus === 'pending') {
    return { label: i18n.t('chat:threads.permission.pending'), tone: 'warn', resolved: false };
  }
  if (effectiveStatus === 'cancelled') {
    return { label: i18n.t('chat:threads.permission.cancelled'), tone: 'neutral', resolved: true };
  }

  const matched = ticket.options.find((opt) => opt.optionId === effectiveOptionId);
  const rejected = matched
    ? isRejectOption(matched)
    : Boolean(effectiveOptionId && REJECT_PATTERN.test(effectiveOptionId));

  return rejected
    ? { label: i18n.t('chat:threads.permission.rejected'), tone: 'danger', resolved: true }
    : { label: i18n.t('chat:threads.permission.allowed'), tone: 'ok', resolved: true };
}

export function filterAndSortHandoffs(
  handoffs: readonly TaskHandoffRecord[],
  threadId?: string | null,
): TaskHandoffRecord[] {
  const targetThreadId = threadId ?? null;
  const scoped = handoffs.filter((item) => (item.threadId ?? null) === targetThreadId);
  return [...scoped].sort((a, b) => {
    const aTerminal = TERMINAL_HANDOFF_STATUSES.has(a.status);
    const bTerminal = TERMINAL_HANDOFF_STATUSES.has(b.status);
    if (aTerminal !== bTerminal) return aTerminal ? 1 : -1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function isTerminalHandoffStatus(status: TaskHandoffStatus): boolean {
  return TERMINAL_HANDOFF_STATUSES.has(status);
}

export function pickDefaultHandoffPartners(
  conversation: ConversationRecord | undefined,
  partners: readonly RegisteredPartnerRecord[],
): { fromPartnerId: string; toPartnerId: string } {
  const memberIds = conversation?.members.map((m) => m.partnerId) ?? [];
  const allIds = partners.map((p) => p.partnerId);
  const orderedIds = Array.from(new Set([...memberIds, ...allIds]));
  const leadId = conversation?.members.find((m) => m.role === 'lead')?.partnerId;
  const fromPartnerId = leadId ?? orderedIds[0] ?? '';
  const toPartnerId = orderedIds.find((id) => id !== fromPartnerId) ?? orderedIds[0] ?? '';
  return { fromPartnerId, toPartnerId };
}

export function formatClockTime(isoString?: string): string {
  if (!isoString) return '';
  return formatLocaleTime(isoString, { hour: '2-digit', minute: '2-digit', hour12: false });
}
