/**
 * Purpose: Card 2 in Settings ->「任务回调」managing Castor MCP endpoint, auto-probe, live chat picker, and test delivery.
 * Context: Built-in first-class Castor callback configuration; toggles persist immediately and never expose Castor to partner mcp.json.
 * Exports/Usage: Export CastorCallbackCard from './CastorCallbackCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../api/callbackClient.ts, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useEffect, useState } from 'react';
import { Radio } from 'lucide-react';
import { probeCastorCallback, sendTestCallback } from '../../../api/callbackClient.ts';
import { Badge, showToast } from '../../../components/ui/index.ts';
import type {
  CallbackDeliveryRecord,
  CallbackSettings,
  CastorProbeResult,
  UpdateCallbackSettingsInput,
} from '../../../types/index.ts';
import { validateCastorDraft } from './callbackChannelFormModel.ts';
import {
  CastorActionFooter,
  CastorEndpointFields,
  CastorFallbackRow,
  CastorProbeBadge,
  CastorToggleRow,
} from './CastorCallbackRows.tsx';

export interface CastorCallbackCardProps {
  readonly settings: CallbackSettings;
  readonly daemonBaseUrl: string;
  readonly autoProbe?: boolean;
  readonly onSave: (patch: UpdateCallbackSettingsInput) => Promise<void>;
  readonly onTestCompleted: (delivery: CallbackDeliveryRecord) => void;
}

function formatAccountIdx(value: number | null | undefined): string {
  return value !== null && value !== undefined ? String(value) : '';
}

function isCastorDraftDirty(settings: CallbackSettings, mcpUrl: string, defaultChatId: string, accountIndexText: string): boolean {
  return (
    mcpUrl.trim() !== settings.castor.mcpUrl ||
    defaultChatId.trim() !== (settings.castor.defaultChatId ?? '') ||
    accountIndexText.trim() !== formatAccountIdx(settings.castor.defaultAccountIndex)
  );
}

function useCastorEndpointDraft(settings: CallbackSettings) {
  const [mcpUrl, setMcpUrl] = useState(settings.castor.mcpUrl);
  const [defaultChatId, setDefaultChatId] = useState(settings.castor.defaultChatId ?? '');
  const [accountIndexText, setAccountIndexText] = useState(() => formatAccountIdx(settings.castor.defaultAccountIndex));

  useEffect(() => {
    setMcpUrl(settings.castor.mcpUrl);
    setDefaultChatId(settings.castor.defaultChatId ?? '');
    setAccountIndexText(formatAccountIdx(settings.castor.defaultAccountIndex));
  }, [settings.castor.mcpUrl, settings.castor.defaultChatId, settings.castor.defaultAccountIndex]);

  const isDirty = isCastorDraftDirty(settings, mcpUrl, defaultChatId, accountIndexText);
  return { mcpUrl, setMcpUrl, defaultChatId, setDefaultChatId, accountIndexText, setAccountIndexText, isDirty };
}

type CastorDraftState = ReturnType<typeof useCastorEndpointDraft>;

async function persistCastorEndpoint(
  draft: CastorDraftState,
  onSave: (patch: UpdateCallbackSettingsInput) => Promise<void>,
): Promise<string> {
  const checked = validateCastorDraft(draft.mcpUrl, draft.accountIndexText);
  if (!checked.ok) throw new Error(checked.error);
  await onSave({
    castor: {
      mcpUrl: checked.mcpUrl,
      defaultChatId: draft.defaultChatId.trim() || null,
      defaultAccountIndex: checked.defaultAccountIndex,
    },
  });
  showToast({ kind: 'success', title: 'Castor 回调配置已保存' });
  return 'Castor 回调配置已保存。';
}

async function runCastorTest(
  draft: CastorDraftState,
  daemonBaseUrl: string,
  onSave: (patch: UpdateCallbackSettingsInput) => Promise<void>,
  onTestCompleted: (delivery: CallbackDeliveryRecord) => void,
): Promise<string> {
  const checked = validateCastorDraft(draft.mcpUrl, draft.accountIndexText);
  if (!checked.ok) throw new Error(checked.error);
  if (draft.isDirty) await persistCastorEndpoint(draft, onSave);
  const chatId = draft.defaultChatId.trim();
  const delivery = await sendTestCallback({
    channel: 'castor',
    ...(chatId ? { chatId } : {}),
    ...(checked.defaultAccountIndex !== null ? { accountIndex: checked.defaultAccountIndex } : {}),
  }, { baseUrl: daemonBaseUrl });
  onTestCompleted(delivery);
  showToast({ kind: delivery.status === 'failed' ? 'warning' : 'success', title: '已发送 Castor 测试回调' });
  const targetLabel = chatId ? `会话 ${chatId}` : 'Castor 新建测试会话';
  return delivery.status === 'delivered' ? `测试回调已送达（${targetLabel}）。` : `测试回调状态：${delivery.status}`;
}

function useAutoProbeEffect(
  enabled: boolean,
  mcpUrl: string,
  daemonBaseUrl: string,
  setProbing: (v: boolean) => void,
  setProbeResult: (r: CastorProbeResult | null) => void,
): void {
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setProbing(true);
    void probeCastorCallback(mcpUrl.trim() || undefined, { baseUrl: daemonBaseUrl })
      .then((res) => { if (!cancelled) setProbeResult(res); })
      .catch((err) => { if (!cancelled) setProbeResult({ reachable: false, mcpUrl: mcpUrl.trim(), error: err instanceof Error ? err.message : String(err) }); })
      .finally(() => { if (!cancelled) setProbing(false); });
    return () => { cancelled = true; };
  }, [enabled, mcpUrl, daemonBaseUrl, setProbing, setProbeResult]);
}

function useCastorCardActions(props: CastorCallbackCardProps, draft: CastorDraftState) {
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probeResult, setProbeResult] = useState<CastorProbeResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);

  useAutoProbeEffect(Boolean(props.autoProbe), props.settings.castor.mcpUrl, props.daemonBaseUrl, setProbing, setProbeResult);

  const commitToggle = async (patch: UpdateCallbackSettingsInput, title: string): Promise<void> => {
    setErrorMsg(null); setFeedbackMsg(null); setSaving(true);
    try { await props.onSave(patch); showToast({ kind: 'success', title }); setFeedbackMsg(title); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };

  const handleSave = async (): Promise<void> => {
    setErrorMsg(null); setFeedbackMsg(null); setSaving(true);
    try { setFeedbackMsg(await persistCastorEndpoint(draft, props.onSave)); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };

  const handleProbe = async (): Promise<void> => {
    setErrorMsg(null); setProbing(true);
    try { setProbeResult(await probeCastorCallback(draft.mcpUrl.trim() || undefined, { baseUrl: props.daemonBaseUrl })); }
    catch (err) { setProbeResult({ reachable: false, mcpUrl: draft.mcpUrl.trim(), error: err instanceof Error ? err.message : String(err) }); }
    finally { setProbing(false); }
  };

  const handleTest = async (): Promise<void> => {
    setErrorMsg(null); setFeedbackMsg(null); setTesting(true);
    try { setFeedbackMsg(await runCastorTest(draft, props.daemonBaseUrl, props.onSave, props.onTestCompleted)); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setTesting(false); }
  };

  const handlePickChat = (chatId: string): void => {
    draft.setDefaultChatId(chatId);
    void commitToggle({ castor: { defaultChatId: chatId || null } }, chatId ? `已设为默认会话 ${chatId}` : '已清空默认 chat_id');
  };

  return { saving, probing, testing, probeResult, errorMsg, feedbackMsg, commitToggle, handleSave, handleProbe, handleTest, handlePickChat };
}

export function CastorCallbackCard(props: CastorCallbackCardProps) {
  const draft = useCastorEndpointDraft(props.settings);
  const act = useCastorCardActions(props, draft);
  return (
    <section className="mbot-callbacks-card" aria-label="Castor 专属回调配置" data-testid="castor-callback-card">
      <div className="mbot-callbacks-card__head">
        <div className="mbot-callbacks-card__title-wrap">
          <div className="mbot-callbacks-card__title-row">
            <Radio size={15} aria-hidden="true" />
            <h3 className="mbot-callbacks-card__title">Castor 专属回调</h3>
            <Badge tone="accent" size="xs">主推内置</Badge>
            <CastorProbeBadge probe={act.probeResult} probing={act.probing} />
          </div>
          <p className="mbot-callbacks-card__desc">
            任务最终完成时通过 Daemon 主动调用 Castor MCP（<code className="mbot-callbacks-mono">castor_chat</code>）回传摘要，不暴露给任何伙伴。
          </p>
        </div>
      </div>
      <CastorToggleRow
        castorEnabled={props.settings.castor.enabled}
        busy={act.saving}
        onCastorChange={(enabled) => void act.commitToggle({ castor: { enabled } }, enabled ? '已开启 Castor 完成回调' : '已关闭 Castor 完成回调')}
      />
      <CastorEndpointFields
        mcpUrl={draft.mcpUrl} onMcpUrlChange={draft.setMcpUrl}
        defaultChatId={draft.defaultChatId} onChatIdChange={draft.setDefaultChatId}
        accountIndexText={draft.accountIndexText} onAccountIndexChange={draft.setAccountIndexText}
        recentChats={act.probeResult?.recentChats ?? []} busy={act.saving} onPickChat={act.handlePickChat}
      />
      <CastorFallbackRow
        autoFallback={props.settings.castor.autoFallbackOnApiMcp}
        missingDefaultChat={!draft.defaultChatId.trim()}
        busy={act.saving}
        onFallbackChange={(autoFallbackOnApiMcp) => void act.commitToggle({ castor: { autoFallbackOnApiMcp } }, autoFallbackOnApiMcp ? '已开启默认 Castor 自动回退' : '已关闭默认 Castor 自动回退')}
      />
      <CastorActionFooter
        isDirty={draft.isDirty} errorMsg={act.errorMsg} feedbackMsg={act.feedbackMsg}
        probing={act.probing} testing={act.testing} saving={act.saving}
        onProbe={() => void act.handleProbe()} onTest={() => void act.handleTest()} onSave={() => void act.handleSave()}
      />
    </section>
  );
}
