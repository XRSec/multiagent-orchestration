/**
 * Purpose: Reusable per-conversation 3-tier notification & final-completion outbound binding section for Group and DM chats.
 * Context: Mounted inside GroupSettingsDrawer (Group) and DmNotificationButton popover (DM) with optimistic updates + rollback.
 * Exports/Usage: Export ConversationNotificationSection, commitConversationNotificationConfig, and ConversationNotificationSectionProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Bell, BellOff, BellRing } from 'lucide-react';
import { Badge, Button, SegmentedControl, Switch, showToast, type SegmentedOption } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { resolveConversationNotificationConfig, type CallbackChannelConfig, type CallbackSettings, type ConversationNotificationConfig, type ConversationNotificationLevel, type ConversationRecord } from '../../types/index.ts';
import './conversationNotification.css';

export interface ConversationNotificationSectionProps {
  readonly conversation: ConversationRecord;
  readonly compact?: boolean;
  readonly onNavigateToCallbacks?: () => void;
}

interface OutboundOption { readonly id: string; readonly label: string; readonly badge: string; }

function resolveLevelHint(level: ConversationNotificationLevel): string {
  if (level === 'alerts_only') return i18n.t('chat:notifications.hintAlertsOnly');
  if (level === 'muted') return i18n.t('chat:notifications.hintMuted');
  return i18n.t('chat:notifications.hintAll');
}

function channelBadgeLabel(ch: CallbackChannelConfig): { label: string; isFeishu: boolean } {
  if (ch.kind === 'feishu_webhook') return { label: i18n.t('chat:notifications.badgeFeishu'), isFeishu: true };
  return { label: ch.kind === 'mcp' ? 'MCP' : 'Webhook', isFeishu: false };
}

export function collectEnabledOutboundOptions(callbacks: CallbackSettings): OutboundOption[] {
  const out: OutboundOption[] = [];
  if (callbacks.castor.enabled) out.push({ id: 'castor', label: i18n.t('chat:notifications.castorLabel'), badge: 'Castor' });
  for (const ch of callbacks.channels) {
    if (ch.enabled) out.push({ id: ch.id, label: ch.name, badge: channelBadgeLabel(ch).label });
  }
  return out;
}

function LevelHeaderIcon({ level }: { readonly level: ConversationNotificationLevel }) {
  if (level === 'muted') return <BellOff size={14} aria-hidden="true" />;
  if (level === 'alerts_only') return <BellRing size={14} aria-hidden="true" />;
  return <Bell size={14} aria-hidden="true" />;
}

export async function commitConversationNotificationConfig(input: {
  readonly conversationId: string;
  readonly prevConfig: ConversationNotificationConfig;
  readonly nextConfig: ConversationNotificationConfig;
  readonly applyLocal: (cfg: ConversationNotificationConfig) => void;
  readonly setSaving: (saving: boolean) => void;
  readonly updateMeta: (id: string, patch: Record<string, unknown>) => Promise<unknown>;
  readonly notifyError: (detail: string) => void;
}): Promise<boolean> {
  input.applyLocal(input.nextConfig);
  input.setSaving(true);
  try {
    await input.updateMeta(input.conversationId, { notifications: input.nextConfig, muted: input.nextConfig.level === 'muted' });
    return true;
  } catch (err) {
    input.applyLocal(input.prevConfig);
    input.notifyError(err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    input.setSaving(false);
  }
}

function useConversationNotificationState(conversation: ConversationRecord) {
  const resolved = resolveConversationNotificationConfig(conversation.meta);
  const resolvedKey = `${resolved.level}:${resolved.outboundChannelIds.join(',')}`;
  const [localConfig, setLocalConfig] = useState<ConversationNotificationConfig>(resolved);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setLocalConfig(resolveConversationNotificationConfig(conversation.meta));
  }, [conversation.id, resolvedKey]);

  const persist = (nextConfig: ConversationNotificationConfig): void => {
    void commitConversationNotificationConfig({
      conversationId: conversation.id,
      prevConfig: localConfig,
      nextConfig,
      applyLocal: setLocalConfig,
      setSaving,
      updateMeta: (id, patch) => daemonStore.updateConversationMeta(id, patch),
      notifyError: (detail) => showToast({ kind: 'error', title: i18n.t('chat:notifications.updateFailed'), detail }),
    });
  };
  return { localConfig, saving, persist };
}

function OutboundBindingList({ options, selectedIds, saving, onToggle, onNavigate }: {
  readonly options: readonly OutboundOption[]; readonly selectedIds: ReadonlySet<string>;
  readonly saving: boolean; readonly onToggle: (channelId: string, enabled: boolean) => void; readonly onNavigate: () => void;
}) {
  const { t } = useTranslation('chat');
  const feishuLabel = t('notifications.badgeFeishu');
  if (options.length === 0) {
    return (
      <div className="mbot-conv-notif__empty" data-testid="conv-notif-empty-channels">
        <span>{t('notifications.emptyChannels')}</span>
        <Button variant="ghost" size="xs" data-testid="conv-notif-goto-callbacks" onClick={onNavigate}><span>{t('notifications.gotoCallbacks')}</span><ArrowUpRight size={12} aria-hidden="true" /></Button>
      </div>
    );
  }
  return (
    <div className="mbot-conv-notif__list" data-testid="conv-notif-outbound-list">
      {options.map((opt) => (
        <div key={opt.id} className="mbot-conv-notif__channel-row" data-testid={`conv-notif-channel-${opt.id}`}>
          <div className="mbot-conv-notif__channel-meta"><span className="mbot-conv-notif__channel-name">{opt.label}</span><Badge tone={opt.badge === feishuLabel ? 'info' : 'neutral'} size="xs">{opt.badge}</Badge></div>
          <Switch checked={selectedIds.has(opt.id)} disabled={saving} ariaLabel={t('notifications.bindChannelAria', { label: opt.label })} data-testid={`conv-notif-channel-toggle-${opt.id}`} onCheckedChange={(checked) => onToggle(opt.id, checked)} />
        </div>
      ))}
    </div>
  );
}

export function ConversationNotificationSection({ conversation, compact = false, onNavigateToCallbacks }: ConversationNotificationSectionProps) {
  const { t } = useTranslation('chat');
  const callbacks = useDaemonStore((s) => s.settings.callbacks);
  const { localConfig, saving, persist } = useConversationNotificationState(conversation);
  const outboundOptions = collectEnabledOutboundOptions(callbacks);
  const currentIds = localConfig.outboundChannelIds ?? [];
  const levelOptions: readonly SegmentedOption<ConversationNotificationLevel>[] = [
    { value: 'all', label: t('notifications.levelAll'), disabled: saving },
    { value: 'alerts_only', label: t('notifications.levelAlertsOnly'), disabled: saving },
    { value: 'muted', label: t('notifications.levelMuted'), disabled: saving },
  ];
  const toggleChannel = (channelId: string, enabled: boolean): void => {
    const nextIds = enabled ? Array.from(new Set([...currentIds, channelId])) : currentIds.filter((id) => id !== channelId);
    persist({ level: localConfig.level, outboundChannelIds: nextIds });
  };

  return (
    <section className={`mbot-conv-notif${compact ? ' mbot-conv-notif--compact' : ''}`} aria-label={t('notifications.sectionAria')} data-testid="conversation-notification-section">
      <div className="mbot-conv-notif__head"><span className="mbot-conv-notif__title"><LevelHeaderIcon level={localConfig.level} /><span>{t('notifications.levelTitle')}</span></span></div>
      <div data-testid="conversation-notification-level">
        <SegmentedControl<ConversationNotificationLevel>
          fullWidth size="xs" ariaLabel={t('notifications.levelTitle')} value={localConfig.level} options={levelOptions}
          onChange={(nextLevel) => { if (!saving && nextLevel !== localConfig.level) persist({ level: nextLevel, outboundChannelIds: currentIds }); }}
        />
      </div>
      <p className="mbot-conv-notif__hint">{resolveLevelHint(localConfig.level)}</p>
      <div className="mbot-conv-notif__subhead"><span className="mbot-conv-notif__label">{t('notifications.outboundSubhead')}</span></div>
      <OutboundBindingList options={outboundOptions} selectedIds={new Set(currentIds)} saving={saving} onToggle={toggleChannel} onNavigate={() => (onNavigateToCallbacks ? onNavigateToCallbacks() : daemonStore.openSettings('callbacks'))} />
    </section>
  );
}
