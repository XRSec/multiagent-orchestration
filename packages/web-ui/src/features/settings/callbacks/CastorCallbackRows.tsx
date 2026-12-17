/**
 * Purpose: Presentational row subcomponents for CastorCallbackCard (probe badge, toggles, endpoint fields, live chat chips, footer).
 * Context: Split out to keep CastorCallbackCard.tsx <= 180L and every function <= 50L with CC <= 10.
 * Exports/Usage: Export CastorProbeBadge, CastorToggleRow, CastorEndpointFields, CastorFallbackRow, and CastorActionFooter.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useTranslation } from 'react-i18next';
import { Activity, AlertTriangle, Save, Send, X } from 'lucide-react';
import { Badge, Button, Input, Switch } from '../../../components/ui/index.ts';
import type { CastorChatSummary, CastorProbeResult } from '../../../types/index.ts';

function formatCastorOnlineDetail(
  probe: CastorProbeResult,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  return [
    probe.extensionConnected === false ? t('callbacks.castor.extDisconnected') : t('callbacks.castor.online'),
    typeof probe.chatsCount === 'number' ? t('callbacks.castor.chatsCount', { count: probe.chatsCount }) : null,
    typeof probe.latencyMs === 'number' ? `${probe.latencyMs}ms` : null,
  ].filter(Boolean).join(' · ');
}

export function CastorProbeBadge({ probe, probing }: { readonly probe: CastorProbeResult | null; readonly probing?: boolean }) {
  const { t } = useTranslation('settings');
  if (!probe) {
    return probing ? <Badge tone="neutral" size="xs" data-testid="castor-probe-status">{t('callbacks.castor.checkingBadge')}</Badge> : null;
  }
  if (!probe.reachable) {
    const suffix = probe.error ? `：${probe.error}` : '';
    return (
      <Badge tone="danger" size="xs" title={probe.error ?? t('callbacks.castor.offlineTooltip')} data-testid="castor-probe-status">
        {t('callbacks.castor.offlineBadge', { suffix })}
      </Badge>
    );
  }
  const tone = probe.extensionConnected === false ? 'warn' : 'ok';
  return <Badge tone={tone} size="xs" data-testid="castor-probe-status">{formatCastorOnlineDetail(probe, t)}</Badge>;
}

export function CastorToggleRow(props: {
  readonly castorEnabled: boolean;
  readonly busy: boolean;
  readonly onCastorChange: (v: boolean) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-callbacks-row">
      <div className="mbot-callbacks-row__main">
        <span className="mbot-callbacks-row__title">{t('callbacks.castor.enableTitle')}</span>
        <span className="mbot-callbacks-row__sub">{t('callbacks.castor.enableSub')}</span>
      </div>
      <div className="mbot-callbacks-row__right">
        <Switch checked={props.castorEnabled} disabled={props.busy} ariaLabel={t('callbacks.castor.enableAria')} data-testid="castor-enabled-switch" onCheckedChange={props.onCastorChange} />
      </div>
    </div>
  );
}

function CastorRecentChatChips(props: {
  readonly chats: readonly CastorChatSummary[];
  readonly selectedChatId: string;
  readonly busy: boolean;
  readonly onPickChat: (chatId: string) => void;
}) {
  const { t } = useTranslation('settings');
  if (props.chats.length === 0 && !props.selectedChatId.trim()) return null;
  return (
    <div className="mbot-callbacks-chats" data-testid="castor-recent-chats">
      <span className="mbot-callbacks-chats__label">{t('callbacks.castor.recentChatsLabel')}</span>
      {props.chats.map((chat) => {
        const active = props.selectedChatId.trim() === chat.chatId;
        const label = chat.title ? (chat.title.length > 20 ? `${chat.title.slice(0, 20)}…` : chat.title) : chat.chatId;
        return (
          <button
            key={chat.chatId}
            type="button"
            disabled={props.busy}
            className={`mbot-callbacks-chat-chip${active ? ' mbot-callbacks-chat-chip--active' : ''}`}
            title={`${chat.title ?? chat.chatId} (${chat.chatId})`}
            data-testid={`castor-chat-chip-${chat.chatId}`}
            onClick={() => props.onPickChat(chat.chatId)}
          >
            {chat.isOpenTab ? <span className="mbot-callbacks-chat-chip__dot" aria-hidden="true" /> : null}
            <span>{label}</span>
          </button>
        );
      })}
      {props.selectedChatId.trim() ? (
        <button
          type="button"
          disabled={props.busy}
          className="mbot-callbacks-chat-chip mbot-callbacks-chat-chip--clear"
          data-testid="castor-chat-chip-clear"
          onClick={() => props.onPickChat('')}
        >
          <X size={11} aria-hidden="true" /><span>{t('callbacks.castor.clearChatBtn')}</span>
        </button>
      ) : null}
    </div>
  );
}

export function CastorEndpointFields(props: {
  readonly mcpUrl: string;
  readonly onMcpUrlChange: (v: string) => void;
  readonly defaultChatId: string;
  readonly onChatIdChange: (v: string) => void;
  readonly accountIndexText: string;
  readonly onAccountIndexChange: (v: string) => void;
  readonly recentChats: readonly CastorChatSummary[];
  readonly busy: boolean;
  readonly onPickChat: (chatId: string) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-callbacks-row mbot-callbacks-row--column">
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-castor-mcp-url">{t('callbacks.castor.mcpUrlLabel')}</label>
        <Input id="mbot-castor-mcp-url" size="md" value={props.mcpUrl} onChange={(e) => props.onMcpUrlChange(e.target.value)} placeholder="http://127.0.0.1:18961/mcp" data-testid="castor-mcp-url-input" />
      </div>
      <div className="mbot-callbacks-grid">
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-castor-chat-id">{t('callbacks.castor.chatIdLabel')}</label>
          <Input id="mbot-castor-chat-id" size="md" value={props.defaultChatId} onChange={(e) => props.onChatIdChange(e.target.value)} placeholder={t('callbacks.castor.chatIdPlaceholder')} data-testid="castor-default-chat-id-input" />
        </div>
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-castor-account-index">{t('callbacks.castor.accountIdxLabel')}</label>
          <Input id="mbot-castor-account-index" size="md" value={props.accountIndexText} onChange={(e) => props.onAccountIndexChange(e.target.value)} placeholder={t('callbacks.castor.accountIdxPlaceholder')} data-testid="castor-default-account-index-input" />
        </div>
      </div>
      <CastorRecentChatChips chats={props.recentChats} selectedChatId={props.defaultChatId} busy={props.busy} onPickChat={props.onPickChat} />
      <span className="mbot-callbacks-row__sub">{t('callbacks.castor.overrideHint')}</span>
    </div>
  );
}

export function CastorFallbackRow(props: {
  readonly autoFallback: boolean;
  readonly missingDefaultChat: boolean;
  readonly busy: boolean;
  readonly onFallbackChange: (v: boolean) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-callbacks-row">
      <div className="mbot-callbacks-row__main">
        <span className="mbot-callbacks-row__title">{t('callbacks.castor.fallbackTitle')}</span>
        <span className="mbot-callbacks-row__sub">{t('callbacks.castor.fallbackSub')}</span>
        {props.autoFallback && props.missingDefaultChat ? (
          <span className="mbot-callbacks-warn" data-testid="castor-fallback-missing-chat-warn">
            <AlertTriangle size={12} aria-hidden="true" />
            <span>{t('callbacks.castor.fallbackWarn')}</span>
          </span>
        ) : null}
      </div>
      <div className="mbot-callbacks-row__right">
        <Switch checked={props.autoFallback} disabled={props.busy} ariaLabel={t('callbacks.castor.fallbackAria')} data-testid="castor-auto-fallback-switch" onCheckedChange={props.onFallbackChange} />
      </div>
    </div>
  );
}

export function CastorActionFooter(props: {
  readonly isDirty: boolean;
  readonly errorMsg: string | null;
  readonly feedbackMsg: string | null;
  readonly probing: boolean;
  readonly testing: boolean;
  readonly saving: boolean;
  readonly onProbe: () => void;
  readonly onTest: () => void;
  readonly onSave: () => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-callbacks-row mbot-callbacks-actions">
      <div className="mbot-callbacks-status-slot">
        {props.errorMsg ? <span className="mbot-callbacks-error" role="alert">{props.errorMsg}</span> : null}
        {!props.errorMsg && props.feedbackMsg ? <span className="mbot-callbacks-feedback">{props.feedbackMsg}</span> : null}
        {!props.errorMsg && !props.feedbackMsg && props.isDirty ? <Badge tone="warn" size="xs" data-testid="castor-dirty-badge">{t('callbacks.castor.dirtyBadge')}</Badge> : null}
      </div>
      <div className="mbot-callbacks-actions__btns">
        <Button variant="secondary" size="sm" loading={props.probing} data-testid="castor-probe-btn" onClick={props.onProbe}>
          <Activity size={13} aria-hidden="true" /><span>{t('callbacks.castor.probeBtn')}</span>
        </Button>
        <Button variant="secondary" size="sm" loading={props.testing} data-testid="castor-test-btn" onClick={props.onTest}>
          <Send size={13} aria-hidden="true" /><span>{t('callbacks.castor.testBtn')}</span>
        </Button>
        <Button variant="cta" size="sm" loading={props.saving} data-testid="castor-save-btn" onClick={props.onSave}>
          <Save size={13} aria-hidden="true" /><span>{t('callbacks.castor.saveBtn')}</span>
        </Button>
      </div>
    </div>
  );
}
