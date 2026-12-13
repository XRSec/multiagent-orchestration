/**
 * Purpose: Presentational row subcomponents for CastorCallbackCard (probe badge, toggles, endpoint fields, live chat chips, footer).
 * Context: Split out to keep CastorCallbackCard.tsx <= 180L and every function <= 50L with CC <= 10.
 * Exports/Usage: Export CastorProbeBadge, CastorToggleRow, CastorEndpointFields, CastorFallbackRow, and CastorActionFooter.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { Activity, AlertTriangle, Save, Send, X } from 'lucide-react';
import { Badge, Button, Input, Switch } from '../../../components/ui/index.ts';
import type { CastorChatSummary, CastorProbeResult } from '../../../types/index.ts';

function formatCastorOnlineDetail(probe: CastorProbeResult): string {
  return [
    probe.extensionConnected === false ? '扩展未连接' : '在线',
    typeof probe.chatsCount === 'number' ? `${probe.chatsCount} 个会话` : null,
    typeof probe.latencyMs === 'number' ? `${probe.latencyMs}ms` : null,
  ].filter(Boolean).join(' · ');
}

export function CastorProbeBadge({ probe, probing }: { readonly probe: CastorProbeResult | null; readonly probing?: boolean }) {
  if (!probe) {
    return probing ? <Badge tone="neutral" size="xs" data-testid="castor-probe-status">检测中…</Badge> : null;
  }
  if (!probe.reachable) {
    const suffix = probe.error ? `：${probe.error}` : '';
    return (
      <Badge tone="danger" size="xs" title={probe.error ?? '无法连接 Castor MCP'} data-testid="castor-probe-status">
        离线{suffix}
      </Badge>
    );
  }
  const tone = probe.extensionConnected === false ? 'warn' : 'ok';
  return <Badge tone={tone} size="xs" data-testid="castor-probe-status">{formatCastorOnlineDetail(probe)}</Badge>;
}

export function CastorToggleRow(props: {
  readonly castorEnabled: boolean;
  readonly busy: boolean;
  readonly onCastorChange: (v: boolean) => void;
}) {
  return (
    <div className="mbot-callbacks-row">
      <div className="mbot-callbacks-row__main">
        <span className="mbot-callbacks-row__title">启用 Castor 完成回调</span>
        <span className="mbot-callbacks-row__sub">使用非阻塞排队投递（wait_for_completion: false），避免阻塞 MBot 调度循环，切换即生效。</span>
      </div>
      <div className="mbot-callbacks-row__right">
        <Switch checked={props.castorEnabled} disabled={props.busy} ariaLabel="启用 Castor 完成回调" data-testid="castor-enabled-switch" onCheckedChange={props.onCastorChange} />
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
  if (props.chats.length === 0 && !props.selectedChatId.trim()) return null;
  return (
    <div className="mbot-callbacks-chats" data-testid="castor-recent-chats">
      <span className="mbot-callbacks-chats__label">快速填入 Castor 会话：</span>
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
          <X size={11} aria-hidden="true" /><span>留空</span>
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
  return (
    <div className="mbot-callbacks-row mbot-callbacks-row--column">
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-castor-mcp-url">Castor MCP 服务地址</label>
        <Input id="mbot-castor-mcp-url" size="md" value={props.mcpUrl} onChange={(e) => props.onMcpUrlChange(e.target.value)} placeholder="http://127.0.0.1:18961/mcp" data-testid="castor-mcp-url-input" />
      </div>
      <div className="mbot-callbacks-grid">
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-castor-chat-id">默认 Gemini chat_id（可选）</label>
          <Input id="mbot-castor-chat-id" size="md" value={props.defaultChatId} onChange={(e) => props.onChatIdChange(e.target.value)} placeholder="留空时由派单传 chatId（均未传则新建会话）" data-testid="castor-default-chat-id-input" />
        </div>
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-castor-account-index">默认 account_index（可选）</label>
          <Input id="mbot-castor-account-index" size="md" value={props.accountIndexText} onChange={(e) => props.onAccountIndexChange(e.target.value)} placeholder="例如 0" data-testid="castor-default-account-index-input" />
        </div>
      </div>
      <CastorRecentChatChips chats={props.recentChats} selectedChatId={props.defaultChatId} busy={props.busy} onPickChat={props.onPickChat} />
      <span className="mbot-callbacks-row__sub">单次外部请求传入的 callback.chatId / callback.accountIndex 将覆盖此处默认值；通常建议留空以便多会话精准回传。</span>
    </div>
  );
}

export function CastorFallbackRow(props: {
  readonly autoFallback: boolean;
  readonly missingDefaultChat: boolean;
  readonly busy: boolean;
  readonly onFallbackChange: (v: boolean) => void;
}) {
  return (
    <div className="mbot-callbacks-row">
      <div className="mbot-callbacks-row__main">
        <span className="mbot-callbacks-row__title">API/MCP 未传参数时自动回退默认 Castor</span>
        <span className="mbot-callbacks-row__sub">当外部 API / MCP 派单未显式携带 callback 字段时，自动挂载默认 Castor 完成回调。</span>
        {props.autoFallback && props.missingDefaultChat ? (
          <span className="mbot-callbacks-warn" data-testid="castor-fallback-missing-chat-warn">
            <AlertTriangle size={12} aria-hidden="true" />
            <span>需先在上方填写或选择一个默认 chat_id，自动回退才会生效。</span>
          </span>
        ) : null}
      </div>
      <div className="mbot-callbacks-row__right">
        <Switch checked={props.autoFallback} disabled={props.busy} ariaLabel="API/MCP 未传参数时自动回退默认 Castor" data-testid="castor-auto-fallback-switch" onCheckedChange={props.onFallbackChange} />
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
  return (
    <div className="mbot-callbacks-row mbot-callbacks-actions">
      <div className="mbot-callbacks-status-slot">
        {props.errorMsg ? <span className="mbot-callbacks-error" role="alert">{props.errorMsg}</span> : null}
        {!props.errorMsg && props.feedbackMsg ? <span className="mbot-callbacks-feedback">{props.feedbackMsg}</span> : null}
        {!props.errorMsg && !props.feedbackMsg && props.isDirty ? <Badge tone="warn" size="xs" data-testid="castor-dirty-badge">有未保存修改</Badge> : null}
      </div>
      <div className="mbot-callbacks-actions__btns">
        <Button variant="secondary" size="sm" loading={props.probing} data-testid="castor-probe-btn" onClick={props.onProbe}>
          <Activity size={13} aria-hidden="true" /><span>检测连接</span>
        </Button>
        <Button variant="secondary" size="sm" loading={props.testing} data-testid="castor-test-btn" onClick={props.onTest}>
          <Send size={13} aria-hidden="true" /><span>发送测试回调</span>
        </Button>
        <Button variant="cta" size="sm" loading={props.saving} data-testid="castor-save-btn" onClick={props.onSave}>
          <Save size={13} aria-hidden="true" /><span>保存配置</span>
        </Button>
      </div>
    </div>
  );
}
