/**
 * Purpose: Pure selectors, permission option mappers, and status metadata for threads-cards components.
 * Context: Keeps React components concise and testable without DOM or store mutations.
 * Exports/Usage: Export partner label, permission option/status helpers, and handoff sorting/metadata utilities.
 * Prerequisites: ../../types/index.ts.
 */
import type { BadgeTone } from '../../components/ui/index.ts';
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

const REJECT_PATTERN = /deny|reject|cancel|decline|block|refuse|拒绝|取消/i;
const ALLOW_PATTERN = /allow|approve|accept|permit|once|always|同意|允许/i;

export const HANDOFF_STATUS_META: Record<TaskHandoffStatus, StatusDisplayMeta> = {
  queued: { label: '排队中', tone: 'neutral' },
  running: { label: '执行中', tone: 'thinking' },
  steered: { label: '已插话', tone: 'info' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'outline' },
};

export const WAKE_KIND_LABELS: Record<WakeKind, string> = {
  resumed: '唤醒恢复',
  'already-active': '复用会话',
  queued: '入队等待',
  steered: '实时注入',
};

export const DELIVERY_MODE_LABELS: Record<MessageDeliveryMode, string> = {
  queue: 'queue · 排队',
  steer: 'steer · 插话',
};

const TERMINAL_HANDOFF_STATUSES = new Set<TaskHandoffStatus>(['completed', 'failed', 'cancelled']);

export function resolvePartnerLabel(
  partnerId: string,
  partners: readonly RegisteredPartnerRecord[],
  explicitName?: string,
): string {
  if (explicitName && explicitName.trim().length > 0) return explicitName.trim();
  const found = partners.find((p) => p.partnerId === partnerId);
  return found?.name ?? partnerId;
}

export function resolveSenderLabel(
  senderKind: SenderKind,
  senderId: string,
  partners: readonly RegisteredPartnerRecord[],
): string {
  if (senderKind === 'user') return '我';
  if (senderKind === 'system') return '系统';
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
    return { label: '等待审批', tone: 'warn', resolved: false };
  }
  if (effectiveStatus === 'cancelled') {
    return { label: '已取消', tone: 'neutral', resolved: true };
  }

  const matched = ticket.options.find((opt) => opt.optionId === effectiveOptionId);
  const rejected = matched
    ? isRejectOption(matched)
    : Boolean(effectiveOptionId && REJECT_PATTERN.test(effectiveOptionId));

  return rejected
    ? { label: '已拒绝', tone: 'danger', resolved: true }
    : { label: '已允许', tone: 'ok', resolved: true };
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
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}
