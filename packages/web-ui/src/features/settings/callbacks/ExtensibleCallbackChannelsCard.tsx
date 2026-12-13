/**
 * Purpose: Card 2 in Settings ->「任务回调」managing isolated Webhook and callback-only MCP channels.
 * Context: Strictly isolated from partner capability pools (mcp.json) and used solely for final task completion callbacks.
 * Exports/Usage: Export ExtensibleCallbackChannelsCard from './ExtensibleCallbackChannelsCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../api/callbackClient.ts, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useState } from 'react';
import { Pencil, Plus, Send, ShieldAlert, Trash2, Webhook } from 'lucide-react';
import { sendTestCallback } from '../../../api/callbackClient.ts';
import { Badge, Button, Switch, showToast } from '../../../components/ui/index.ts';
import type {
  CallbackChannelConfig,
  CallbackDeliveryRecord,
  UpdateCallbackSettingsInput,
} from '../../../types/index.ts';
import { CallbackChannelForm } from './CallbackChannelForm.tsx';
import {
  buildChannelFromDraft,
  channelToDraft,
  createEmptyChannelDraft,
  formatChannelTargetSummary,
  type ChannelFormDraft,
} from './callbackChannelFormModel.ts';

export interface ExtensibleCallbackChannelsCardProps {
  readonly channels: readonly CallbackChannelConfig[];
  readonly daemonBaseUrl: string;
  readonly onSaveChannels: (patch: UpdateCallbackSettingsInput) => Promise<void>;
  readonly onTestCompleted: (delivery: CallbackDeliveryRecord) => void;
}

interface ChannelRowProps {
  readonly channel: CallbackChannelConfig;
  readonly testingId: string | null;
  readonly busy: boolean;
  readonly onToggle: (channel: CallbackChannelConfig, enabled: boolean) => void;
  readonly onTest: (channel: CallbackChannelConfig) => void;
  readonly onEdit: (channel: CallbackChannelConfig) => void;
  readonly onDelete: (channel: CallbackChannelConfig) => void;
}

function ChannelRowItem({ channel, testingId, busy, onToggle, onTest, onEdit, onDelete }: ChannelRowProps) {
  const kindLabel = channel.kind === 'mcp' ? `MCP (${channel.transport.toUpperCase()})` : 'Webhook';
  return (
    <div className="mbot-callbacks-channel-item" data-testid={`callback-channel-row-${channel.id}`}>
      <div className="mbot-callbacks-channel-item__meta">
        <div className="mbot-callbacks-channel-item__top">
          <span className="mbot-callbacks-row__title">{channel.name}</span>
          <Badge tone={channel.kind === 'webhook' ? 'info' : 'neutral'} size="xs">{kindLabel}</Badge>
          <Badge tone="neutral" size="xs" mono>{channel.id}</Badge>
        </div>
        <span className="mbot-callbacks-mono">{formatChannelTargetSummary(channel)}</span>
      </div>
      <div className="mbot-callbacks-channel-item__actions">
        <Switch checked={channel.enabled} disabled={busy} ariaLabel={`启用通道 ${channel.name}`} data-testid={`channel-toggle-${channel.id}`} onCheckedChange={(en) => onToggle(channel, en)} />
        <Button variant="secondary" size="xs" loading={testingId === channel.id} disabled={busy} data-testid={`channel-test-${channel.id}`} onClick={() => onTest(channel)}>
          <Send size={12} aria-hidden="true" /><span>测试</span>
        </Button>
        <Button variant="ghost" size="xs" disabled={busy} data-testid={`channel-edit-${channel.id}`} onClick={() => onEdit(channel)}>
          <Pencil size={12} aria-hidden="true" /><span>编辑</span>
        </Button>
        <Button variant="ghost" size="xs" disabled={busy} data-testid={`channel-delete-${channel.id}`} onClick={() => onDelete(channel)}>
          <Trash2 size={12} aria-hidden="true" /><span>删除</span>
        </Button>
      </div>
    </div>
  );
}

function buildUpdatedChannels(
  channels: readonly CallbackChannelConfig[],
  builtChannel: CallbackChannelConfig,
): { readonly next: CallbackChannelConfig[]; readonly exists: boolean } {
  const exists = channels.some((c) => c.id === builtChannel.id);
  const next = exists
    ? channels.map((c) => (c.id === builtChannel.id ? builtChannel : c))
    : [...channels, builtChannel];
  return { next, exists };
}

function useChannelCardActions(
  channels: readonly CallbackChannelConfig[],
  daemonBaseUrl: string,
  onSaveChannels: (patch: UpdateCallbackSettingsInput) => Promise<void>,
  onTestCompleted: (delivery: CallbackDeliveryRecord) => void,
) {
  const [draft, setDraft] = useState<ChannelFormDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const persist = async (next: readonly CallbackChannelConfig[], title: string): Promise<boolean> => {
    setErrorMsg(null); setSaving(true);
    try { await onSaveChannels({ channels: next }); showToast({ kind: 'success', title }); return true; }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); return false; }
    finally { setSaving(false); }
  };

  const handleSubmitForm = async (): Promise<void> => {
    if (!draft) return;
    const built = buildChannelFromDraft(draft, channels);
    if (!built.ok) { setErrorMsg(built.error); return; }
    const { next, exists } = buildUpdatedChannels(channels, built.channel);
    if (await persist(next, exists ? '回调通道已更新' : '回调通道已添加')) setDraft(null);
  };

  const handleToggle = (channel: CallbackChannelConfig, enabled: boolean): void => {
    void persist(channels.map((c) => (c.id === channel.id ? { ...c, enabled } : c)), enabled ? `已启用 ${channel.name}` : `已停用 ${channel.name}`);
  };

  const handleDelete = (channel: CallbackChannelConfig): void => {
    if (draft?.editingId === channel.id) setDraft(null);
    void persist(channels.filter((c) => c.id !== channel.id), `已删除通道 ${channel.name}`);
  };

  const handleTest = async (channel: CallbackChannelConfig): Promise<void> => {
    setErrorMsg(null); setTestingId(channel.id);
    try {
      const delivery = await sendTestCallback({ channel: channel.id }, { baseUrl: daemonBaseUrl });
      onTestCompleted(delivery);
      showToast({ kind: delivery.status === 'failed' ? 'warning' : 'success', title: `已触发测试：${channel.name}` });
    } catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setTestingId(null); }
  };

  return { draft, setDraft, saving, testingId, errorMsg, setErrorMsg, handleSubmitForm, handleToggle, handleDelete, handleTest };
}

function ChannelsCardHeader({ busy, onAdd }: { readonly busy: boolean; readonly onAdd: () => void }) {
  return (
    <>
      <div className="mbot-callbacks-card__head">
        <div className="mbot-callbacks-card__title-wrap">
          <div className="mbot-callbacks-card__title-row">
            <Webhook size={15} aria-hidden="true" />
            <h3 className="mbot-callbacks-card__title">扩展回调通道</h3>
            <Badge tone="neutral" size="xs">Webhook / 独立 MCP</Badge>
          </div>
          <p className="mbot-callbacks-card__desc">支持自定义 Webhook HTTP 通知或独立的回调专用 MCP 工具，与伙伴能力库完全隔离。</p>
        </div>
        <Button variant="secondary" size="sm" disabled={busy} data-testid="add-callback-channel-btn" onClick={onAdd}>
          <Plus size={13} aria-hidden="true" /><span>添加通道</span>
        </Button>
      </div>
      <div className="mbot-callbacks-notice" data-testid="callback-isolation-notice">
        <ShieldAlert size={14} aria-hidden="true" />
        <span>仅用于任务最终完成回调，不会注入给任何伙伴</span>
      </div>
    </>
  );
}

export function ExtensibleCallbackChannelsCard(props: ExtensibleCallbackChannelsCardProps) {
  const act = useChannelCardActions(props.channels, props.daemonBaseUrl, props.onSaveChannels, props.onTestCompleted);
  const extensibleChannels = props.channels.filter((ch) => ch.kind !== 'feishu_webhook');
  return (
    <section className="mbot-callbacks-card" aria-label="扩展回调通道配置" data-testid="extensible-callback-channels-card">
      <ChannelsCardHeader busy={act.saving} onAdd={() => { act.setErrorMsg(null); act.setDraft(createEmptyChannelDraft()); }} />
      {act.draft ? (
        <CallbackChannelForm
          draft={act.draft}
          saving={act.saving}
          errorMsg={act.errorMsg}
          onChange={act.setDraft}
          onSubmit={() => void act.handleSubmitForm()}
          onCancel={() => { act.setErrorMsg(null); act.setDraft(null); }}
        />
      ) : null}
      {!act.draft && act.errorMsg ? (
        <div className="mbot-callbacks-row"><span className="mbot-callbacks-error" role="alert">{act.errorMsg}</span></div>
      ) : null}
      {extensibleChannels.length === 0 ? (
        <div className="mbot-callbacks-empty">暂未配置扩展回调通道。点击右上角「添加通道」可新增 Webhook 或回调专用 MCP。</div>
      ) : (
        extensibleChannels.map((ch) => (
          <ChannelRowItem
            key={ch.id}
            channel={ch}
            testingId={act.testingId}
            busy={act.saving}
            onToggle={act.handleToggle}
            onTest={(item) => void act.handleTest(item)}
            onEdit={(item) => { act.setErrorMsg(null); act.setDraft(channelToDraft(item)); }}
            onDelete={act.handleDelete}
          />
        ))
      )}
    </section>
  );
}
