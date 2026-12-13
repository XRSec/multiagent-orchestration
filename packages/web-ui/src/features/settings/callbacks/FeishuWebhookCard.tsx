/**
 * Purpose: Dedicated Settings ->「任务回调」card for one-way Feishu Custom Bot Webhook channels.
 * Context: Mounted below CastorCallbackCard; manages kind === 'feishu_webhook' channels while preserving non-Feishu channels.
 * Exports/Usage: Export FeishuWebhookCard, FeishuWebhookCardProps, maskWebhookUrl, and mergeFeishuChannel from './FeishuWebhookCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../api/callbackClient.ts, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useState } from 'react';
import { BellRing, Eye, EyeOff, Pencil, Plus, Send, ShieldAlert, Trash2 } from 'lucide-react';
import { sendTestCallback } from '../../../api/callbackClient.ts';
import { Badge, Button, Input, Switch, showToast } from '../../../components/ui/index.ts';
import type { CallbackChannelConfig, CallbackDeliveryRecord, FeishuWebhookCallbackChannelConfig, UpdateCallbackSettingsInput } from '../../../types/index.ts';
import { isValidHttpUrl } from './callbackChannelFormModel.ts';

export interface FeishuWebhookCardProps {
  readonly channels: readonly CallbackChannelConfig[];
  readonly daemonBaseUrl: string;
  readonly onSaveChannels: (patch: UpdateCallbackSettingsInput) => Promise<void>;
  readonly onTestCompleted: (delivery: CallbackDeliveryRecord) => void;
}

interface FeishuDraft { readonly editingId: string | null; readonly name: string; readonly webhookUrl: string; readonly secret: string; readonly enabled: boolean; }

const emptyDraft = (): FeishuDraft => ({ editingId: null, name: '', webhookUrl: '', secret: '', enabled: true });

export function maskWebhookUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const tail = parsed.pathname.length > 12 ? `/...${parsed.pathname.slice(-8)}` : parsed.pathname;
    return `${parsed.origin}${tail}`;
  } catch {
    return raw.length > 36 ? `${raw.slice(0, 24)}...${raw.slice(-8)}` : raw;
  }
}

function nextFeishuId(name: string, existing: readonly CallbackChannelConfig[]): string {
  const taken = new Set(existing.map((c) => c.id));
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'bot';
  let candidate = `feishu-${slug}`;
  for (let idx = 2; taken.has(candidate) || candidate === 'castor'; idx += 1) candidate = `feishu-${slug}-${idx}`;
  return candidate;
}

function validateFeishuDraft(draft: FeishuDraft, all: readonly CallbackChannelConfig[]): { ok: true; channel: FeishuWebhookCallbackChannelConfig } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: '请填写飞书机器人名称。' };
  const webhookUrl = draft.webhookUrl.trim();
  if (!isValidHttpUrl(webhookUrl)) return { ok: false, error: 'Webhook URL 必须为有效的 http:// 或 https:// 地址。' };
  const secret = draft.secret.trim();
  const id = draft.editingId ?? nextFeishuId(name, all);
  return { ok: true, channel: { id, name, kind: 'feishu_webhook', enabled: draft.enabled, webhookUrl, ...(secret ? { secret } : {}) } };
}

export function mergeFeishuChannel(all: readonly CallbackChannelConfig[], nextCh: FeishuWebhookCallbackChannelConfig): CallbackChannelConfig[] {
  const others = all.filter((c) => c.kind !== 'feishu_webhook');
  const feishu = all.filter((c): c is FeishuWebhookCallbackChannelConfig => c.kind === 'feishu_webhook');
  const updated = feishu.some((c) => c.id === nextCh.id) ? feishu.map((c) => (c.id === nextCh.id ? nextCh : c)) : [...feishu, nextCh];
  return [...others, ...updated];
}

function FeishuChannelRow({ ch, busy, testingId, onToggle, onTest, onEdit, onDelete }: {
  readonly ch: FeishuWebhookCallbackChannelConfig; readonly busy: boolean; readonly testingId: string | null;
  readonly onToggle: (ch: FeishuWebhookCallbackChannelConfig, en: boolean) => void;
  readonly onTest: (ch: FeishuWebhookCallbackChannelConfig) => void;
  readonly onEdit: (ch: FeishuWebhookCallbackChannelConfig) => void;
  readonly onDelete: (ch: FeishuWebhookCallbackChannelConfig) => void;
}) {
  return (
    <div className="mbot-callbacks-channel-item" data-testid={`feishu-channel-row-${ch.id}`}>
      <div className="mbot-callbacks-channel-item__meta">
        <div className="mbot-callbacks-channel-item__top">
          <span className="mbot-callbacks-row__title">{ch.name}</span>
          <Badge tone="info" size="xs">飞书 Webhook</Badge>
          {ch.secret ? <Badge tone="ok" size="xs">已加签</Badge> : null}
          <Badge tone="neutral" size="xs" mono>{ch.id}</Badge>
        </div>
        <span className="mbot-callbacks-mono">{maskWebhookUrl(ch.webhookUrl)}</span>
      </div>
      <div className="mbot-callbacks-channel-item__actions">
        <Switch checked={ch.enabled} disabled={busy} ariaLabel={`启用飞书通道 ${ch.name}`} data-testid={`feishu-toggle-${ch.id}`} onCheckedChange={(en) => onToggle(ch, en)} />
        <Button variant="secondary" size="xs" loading={testingId === ch.id} disabled={busy} data-testid={`feishu-test-${ch.id}`} onClick={() => onTest(ch)}><Send size={12} aria-hidden="true" /><span>发送测试卡片</span></Button>
        <Button variant="ghost" size="xs" disabled={busy} data-testid={`feishu-edit-${ch.id}`} onClick={() => onEdit(ch)}><Pencil size={12} aria-hidden="true" /><span>编辑</span></Button>
        <Button variant="ghost" size="xs" disabled={busy} data-testid={`feishu-delete-${ch.id}`} onClick={() => onDelete(ch)}><Trash2 size={12} aria-hidden="true" /><span>删除</span></Button>
      </div>
    </div>
  );
}

function FeishuForm({ draft, saving, errorMsg, onChange, onSubmit, onCancel }: {
  readonly draft: FeishuDraft; readonly saving: boolean; readonly errorMsg: string | null;
  readonly onChange: (next: FeishuDraft) => void; readonly onSubmit: () => void; readonly onCancel: () => void;
}) {
  const [showSecret, setShowSecret] = useState(false);
  return (
    <div className="mbot-callbacks-form" data-testid="feishu-webhook-form">
      <div className="mbot-callbacks-actions">
        <span className="mbot-callbacks-row__title">{draft.editingId ? '编辑飞书群机器人' : '新增飞书群机器人'}</span>
        <Switch checked={draft.enabled} label="启用此通道" ariaLabel="启用飞书 Webhook 通道" data-testid="feishu-enabled-switch" onCheckedChange={(enabled) => onChange({ ...draft, enabled })} />
      </div>
      <div className="mbot-callbacks-grid">
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-feishu-name">名称</label>
          <Input id="mbot-feishu-name" size="md" value={draft.name} placeholder="开发进度群" data-testid="feishu-name-input" onChange={(e) => onChange({ ...draft, name: e.target.value })} />
        </div>
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-feishu-secret">可选加签密钥</label>
          <Input id="mbot-feishu-secret" size="md" type={showSecret ? 'text' : 'password'} value={draft.secret} placeholder="留空则不加签" data-testid="feishu-secret-input" onChange={(e) => onChange({ ...draft, secret: e.target.value })}
            trailing={<button type="button" className="mbot-callbacks-secret-btn" aria-label={showSecret ? '隐藏加签密钥' : '显示加签密钥'} data-testid="feishu-secret-toggle" onClick={() => setShowSecret((v) => !v)}>{showSecret ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}</button>} />
        </div>
      </div>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-feishu-url">Webhook URL</label>
        <Input id="mbot-feishu-url" size="md" value={draft.webhookUrl} placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." data-testid="feishu-url-input" onChange={(e) => onChange({ ...draft, webhookUrl: e.target.value })} />
      </div>
      <div className="mbot-callbacks-actions">
        <div>{errorMsg ? <span className="mbot-callbacks-error" role="alert">{errorMsg}</span> : null}</div>
        <div className="mbot-callbacks-actions__btns">
          <Button variant="ghost" size="sm" onClick={onCancel} data-testid="feishu-cancel-btn">取消</Button>
          <Button variant="cta" size="sm" loading={saving} onClick={onSubmit} data-testid="feishu-save-btn">保存</Button>
        </div>
      </div>
    </div>
  );
}

function useFeishuActions(props: FeishuWebhookCardProps) {
  const [draft, setDraft] = useState<FeishuDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const persist = async (nextChannels: readonly CallbackChannelConfig[], title: string): Promise<boolean> => {
    setErrorMsg(null); setSaving(true);
    try { await props.onSaveChannels({ channels: nextChannels }); showToast({ kind: 'success', title }); return true; }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); return false; }
    finally { setSaving(false); }
  };
  const submit = async (): Promise<void> => {
    if (!draft) return;
    const res = validateFeishuDraft(draft, props.channels);
    if (!res.ok) { setErrorMsg(res.error); return; }
    if (await persist(mergeFeishuChannel(props.channels, res.channel), draft.editingId ? '飞书通道已更新' : '飞书通道已添加')) setDraft(null);
  };
  const toggle = (ch: FeishuWebhookCallbackChannelConfig, enabled: boolean): void => void persist(mergeFeishuChannel(props.channels, { ...ch, enabled }), enabled ? `已启用 ${ch.name}` : `已停用 ${ch.name}`);
  const remove = (ch: FeishuWebhookCallbackChannelConfig): void => { if (draft?.editingId === ch.id) setDraft(null); void persist(props.channels.filter((c) => c.id !== ch.id), `已删除飞书通道 ${ch.name}`); };
  const testCard = async (ch: FeishuWebhookCallbackChannelConfig): Promise<void> => {
    setErrorMsg(null); setTestingId(ch.id);
    try { const d = await sendTestCallback({ channel: ch.id }, { baseUrl: props.daemonBaseUrl }); props.onTestCompleted(d); showToast({ kind: d.status === 'failed' ? 'warning' : 'success', title: `已发送测试卡片：${ch.name}` }); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setTestingId(null); }
  };
  return { draft, setDraft, saving, testingId, errorMsg, setErrorMsg, submit, toggle, remove, testCard };
}

export function FeishuWebhookCard(props: FeishuWebhookCardProps) {
  const act = useFeishuActions(props);
  const feishuChannels = props.channels.filter((c): c is FeishuWebhookCallbackChannelConfig => c.kind === 'feishu_webhook');
  return (
    <section className="mbot-callbacks-card" aria-label="飞书群机器人 Webhook 配置" data-testid="feishu-webhook-card">
      <div className="mbot-callbacks-card__head">
        <div className="mbot-callbacks-card__title-wrap">
          <div className="mbot-callbacks-card__title-row"><BellRing size={15} aria-hidden="true" /><h3 className="mbot-callbacks-card__title">飞书群机器人 Webhook</h3><Badge tone="accent" size="xs">飞书卡片</Badge></div>
          <p className="mbot-callbacks-card__desc">通过飞书自定义群机器人 Webhook 推送任务完成、失败与人工确认交互卡片。</p>
        </div>
        <Button variant="secondary" size="sm" disabled={act.saving} data-testid="add-feishu-webhook-btn" onClick={() => { act.setErrorMsg(null); act.setDraft(emptyDraft()); }}><Plus size={13} aria-hidden="true" /><span>添加飞书机器人</span></Button>
      </div>
      <div className="mbot-callbacks-notice" data-testid="feishu-isolation-notice"><ShieldAlert size={14} aria-hidden="true" /><span>仅单向发送完成/异常卡片，不接入双向 IM，不注入伙伴工具</span></div>
      {act.draft ? <FeishuForm draft={act.draft} saving={act.saving} errorMsg={act.errorMsg} onChange={act.setDraft} onSubmit={() => void act.submit()} onCancel={() => { act.setErrorMsg(null); act.setDraft(null); }} /> : null}
      {!act.draft && act.errorMsg ? <div className="mbot-callbacks-row"><span className="mbot-callbacks-error" role="alert">{act.errorMsg}</span></div> : null}
      {feishuChannels.length === 0 ? <div className="mbot-callbacks-empty">暂未配置飞书群机器人 Webhook。点击右上角「添加飞书机器人」可快速绑定。</div> : feishuChannels.map((ch) => (
        <FeishuChannelRow key={ch.id} ch={ch} busy={act.saving} testingId={act.testingId} onToggle={act.toggle} onTest={(item) => void act.testCard(item)} onEdit={(item) => { act.setErrorMsg(null); act.setDraft({ editingId: item.id, name: item.name, webhookUrl: item.webhookUrl, secret: item.secret ?? '', enabled: item.enabled }); }} onDelete={act.remove} />
      ))}
    </section>
  );
}
