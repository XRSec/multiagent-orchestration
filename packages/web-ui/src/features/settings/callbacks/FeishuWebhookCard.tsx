/**
 * Purpose: Dedicated Settings Task Callbacks card for one-way Feishu Custom Bot Webhook channels.
 * Context: Mounted below CastorCallbackCard; manages kind === 'feishu_webhook' channels while preserving non-Feishu channels.
 * Exports/Usage: Export FeishuWebhookCard, FeishuWebhookCardProps, maskWebhookUrl, and mergeFeishuChannel from './FeishuWebhookCard.tsx'.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../../api/callbackClient.ts, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BellRing, Eye, EyeOff, Pencil, Plus, Send, ShieldAlert, Trash2 } from 'lucide-react';
import { sendTestCallback } from '../../../api/callbackClient.ts';
import { Badge, Button, Input, Switch, showToast } from '../../../components/ui/index.ts';
import { i18n } from '../../../i18n/index.ts';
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
  if (!name) return { ok: false, error: i18n.t('settings:callbacks.feishu.nameRequiredErr') };
  const webhookUrl = draft.webhookUrl.trim();
  if (!isValidHttpUrl(webhookUrl)) return { ok: false, error: i18n.t('settings:callbacks.feishu.urlInvalidErr') };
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
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-callbacks-channel-item" data-testid={`feishu-channel-row-${ch.id}`}>
      <div className="mbot-callbacks-channel-item__meta">
        <div className="mbot-callbacks-channel-item__top">
          <span className="mbot-callbacks-row__title">{ch.name}</span>
          <Badge tone="info" size="xs">{t('callbacks.feishu.webhookBadge')}</Badge>
          {ch.secret ? <Badge tone="ok" size="xs">{t('callbacks.feishu.signedBadge')}</Badge> : null}
          <Badge tone="neutral" size="xs" mono>{ch.id}</Badge>
        </div>
        <span className="mbot-callbacks-mono">{maskWebhookUrl(ch.webhookUrl)}</span>
      </div>
      <div className="mbot-callbacks-channel-item__actions">
        <Switch checked={ch.enabled} disabled={busy} ariaLabel={t('callbacks.feishu.toggleAria', { name: ch.name })} data-testid={`feishu-toggle-${ch.id}`} onCheckedChange={(en) => onToggle(ch, en)} />
        <Button variant="secondary" size="xs" loading={testingId === ch.id} disabled={busy} data-testid={`feishu-test-${ch.id}`} onClick={() => onTest(ch)}><Send size={12} aria-hidden="true" /><span>{t('callbacks.feishu.testCardBtn')}</span></Button>
        <Button variant="ghost" size="xs" disabled={busy} data-testid={`feishu-edit-${ch.id}`} onClick={() => onEdit(ch)}><Pencil size={12} aria-hidden="true" /><span>{t('callbacks.feishu.editBtn')}</span></Button>
        <Button variant="ghost" size="xs" disabled={busy} data-testid={`feishu-delete-${ch.id}`} onClick={() => onDelete(ch)}><Trash2 size={12} aria-hidden="true" /><span>{t('callbacks.feishu.deleteBtn')}</span></Button>
      </div>
    </div>
  );
}

function FeishuForm({ draft, saving, errorMsg, onChange, onSubmit, onCancel }: {
  readonly draft: FeishuDraft; readonly saving: boolean; readonly errorMsg: string | null;
  readonly onChange: (next: FeishuDraft) => void; readonly onSubmit: () => void; readonly onCancel: () => void;
}) {
  const { t } = useTranslation('settings');
  const [showSecret, setShowSecret] = useState(false);
  return (
    <div className="mbot-callbacks-form" data-testid="feishu-webhook-form">
      <div className="mbot-callbacks-actions">
        <span className="mbot-callbacks-row__title">{draft.editingId ? t('callbacks.feishu.editTitle') : t('callbacks.feishu.addTitle')}</span>
        <Switch checked={draft.enabled} label={t('callbacks.feishu.enableSwitchLabel')} ariaLabel={t('callbacks.feishu.enableSwitchAria')} data-testid="feishu-enabled-switch" onCheckedChange={(enabled) => onChange({ ...draft, enabled })} />
      </div>
      <div className="mbot-callbacks-grid">
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-feishu-name">{t('callbacks.feishu.nameLabel')}</label>
          <Input id="mbot-feishu-name" size="md" value={draft.name} placeholder={t('callbacks.feishu.namePlaceholder')} data-testid="feishu-name-input" onChange={(e) => onChange({ ...draft, name: e.target.value })} />
        </div>
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-feishu-secret">{t('callbacks.feishu.secretLabel')}</label>
          <Input id="mbot-feishu-secret" size="md" type={showSecret ? 'text' : 'password'} value={draft.secret} placeholder={t('callbacks.feishu.secretPlaceholder')} data-testid="feishu-secret-input" onChange={(e) => onChange({ ...draft, secret: e.target.value })}
            trailing={<button type="button" className="mbot-callbacks-secret-btn" aria-label={showSecret ? t('callbacks.feishu.hideSecretAria') : t('callbacks.feishu.showSecretAria')} data-testid="feishu-secret-toggle" onClick={() => setShowSecret((v) => !v)}>{showSecret ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}</button>} />
        </div>
      </div>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-feishu-url">{t('callbacks.feishu.urlLabel')}</label>
        <Input id="mbot-feishu-url" size="md" value={draft.webhookUrl} placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." data-testid="feishu-url-input" onChange={(e) => onChange({ ...draft, webhookUrl: e.target.value })} />
      </div>
      <div className="mbot-callbacks-actions">
        <div>{errorMsg ? <span className="mbot-callbacks-error" role="alert">{errorMsg}</span> : null}</div>
        <div className="mbot-callbacks-actions__btns">
          <Button variant="ghost" size="sm" onClick={onCancel} data-testid="feishu-cancel-btn">{t('callbacks.feishu.cancelBtn')}</Button>
          <Button variant="cta" size="sm" loading={saving} onClick={onSubmit} data-testid="feishu-save-btn">{t('callbacks.feishu.saveBtn')}</Button>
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
    if (await persist(mergeFeishuChannel(props.channels, res.channel), i18n.t(draft.editingId ? 'settings:callbacks.feishu.updatedToast' : 'settings:callbacks.feishu.addedToast'))) setDraft(null);
  };
  const toggle = (ch: FeishuWebhookCallbackChannelConfig, enabled: boolean): void => void persist(mergeFeishuChannel(props.channels, { ...ch, enabled }), i18n.t(enabled ? 'settings:callbacks.feishu.enabledToast' : 'settings:callbacks.feishu.disabledToast', { name: ch.name }));
  const remove = (ch: FeishuWebhookCallbackChannelConfig): void => { if (draft?.editingId === ch.id) setDraft(null); void persist(props.channels.filter((c) => c.id !== ch.id), i18n.t('settings:callbacks.feishu.deletedToast', { name: ch.name })); };
  const testCard = async (ch: FeishuWebhookCallbackChannelConfig): Promise<void> => {
    setErrorMsg(null); setTestingId(ch.id);
    try { const d = await sendTestCallback({ channel: ch.id }, { baseUrl: props.daemonBaseUrl }); props.onTestCompleted(d); showToast({ kind: d.status === 'failed' ? 'warning' : 'success', title: i18n.t('settings:callbacks.feishu.testCardToast', { name: ch.name }) }); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setTestingId(null); }
  };
  return { draft, setDraft, saving, testingId, errorMsg, setErrorMsg, submit, toggle, remove, testCard };
}

export function FeishuWebhookCard(props: FeishuWebhookCardProps) {
  const { t } = useTranslation('settings');
  const act = useFeishuActions(props);
  const feishuChannels = props.channels.filter((c): c is FeishuWebhookCallbackChannelConfig => c.kind === 'feishu_webhook');
  return (
    <section className="mbot-callbacks-card" aria-label={t('callbacks.feishu.ariaLabel')} data-testid="feishu-webhook-card">
      <div className="mbot-callbacks-card__head">
        <div className="mbot-callbacks-card__title-wrap">
          <div className="mbot-callbacks-card__title-row"><BellRing size={15} aria-hidden="true" /><h3 className="mbot-callbacks-card__title">{t('callbacks.feishu.title')}</h3><Badge tone="accent" size="xs">{t('callbacks.feishu.cardBadge')}</Badge></div>
          <p className="mbot-callbacks-card__desc">{t('callbacks.feishu.desc')}</p>
        </div>
        <Button variant="secondary" size="sm" disabled={act.saving} data-testid="add-feishu-webhook-btn" onClick={() => { act.setErrorMsg(null); act.setDraft(emptyDraft()); }}><Plus size={13} aria-hidden="true" /><span>{t('callbacks.feishu.addBtn')}</span></Button>
      </div>
      <div className="mbot-callbacks-notice" data-testid="feishu-isolation-notice"><ShieldAlert size={14} aria-hidden="true" /><span>{t('callbacks.feishu.isolationNotice')}</span></div>
      {act.draft ? <FeishuForm draft={act.draft} saving={act.saving} errorMsg={act.errorMsg} onChange={act.setDraft} onSubmit={() => void act.submit()} onCancel={() => { act.setErrorMsg(null); act.setDraft(null); }} /> : null}
      {!act.draft && act.errorMsg ? <div className="mbot-callbacks-row"><span className="mbot-callbacks-error" role="alert">{act.errorMsg}</span></div> : null}
      {feishuChannels.length === 0 ? <div className="mbot-callbacks-empty">{t('callbacks.feishu.empty')}</div> : feishuChannels.map((ch) => (
        <FeishuChannelRow key={ch.id} ch={ch} busy={act.saving} testingId={act.testingId} onToggle={act.toggle} onTest={(item) => void act.testCard(item)} onEdit={(item) => { act.setErrorMsg(null); act.setDraft({ editingId: item.id, name: item.name, webhookUrl: item.webhookUrl, secret: item.secret ?? '', enabled: item.enabled }); }} onDelete={act.remove} />
      ))}
    </section>
  );
}
