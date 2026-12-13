/**
 * Purpose: Global Task Callback policy card in Settings ->「任务回调」for master switch and trigger scope.
 * Context: Separates global outbound callback controls from Castor-specific endpoint configuration with instant persistence.
 * Exports/Usage: Export CallbackGlobalCard and CallbackGlobalCardProps from './CallbackGlobalCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Badge, SegmentedControl, Switch, showToast } from '../../../components/ui/index.ts';
import type { CallbackDefaultScope, CallbackSettings, UpdateCallbackSettingsInput } from '../../../types/index.ts';

const SCOPE_OPTIONS: ReadonlyArray<{ readonly value: CallbackDefaultScope; readonly label: string }> = [
  { value: 'api_mcp_only', label: '仅 API / MCP 外部派单' },
  { value: 'api_mcp_and_routines', label: '含定时任务' },
];

export interface CallbackGlobalCardProps {
  readonly settings: CallbackSettings;
  readonly onSave: (patch: UpdateCallbackSettingsInput) => Promise<void>;
}

function GlobalCardHeader({ enabled }: { readonly enabled: boolean }) {
  return (
    <div className="mbot-callbacks-card__head">
      <div className="mbot-callbacks-card__title-wrap">
        <div className="mbot-callbacks-card__title-row">
          <ShieldCheck size={15} aria-hidden="true" />
          <h3 className="mbot-callbacks-card__title">全局回调策略</h3>
          <Badge tone={enabled ? 'ok' : 'neutral'} size="xs" data-testid="callbacks-master-badge">
            {enabled ? '已启用' : '已停用'}
          </Badge>
        </div>
        <p className="mbot-callbacks-card__desc">
          统一控制 Castor、飞书群机器人及扩展通道的最终完成回调开关与触发来源；改动立即生效。
        </p>
      </div>
    </div>
  );
}

function GlobalPolicyRows(props: {
  readonly enabled: boolean;
  readonly defaultScope: CallbackDefaultScope;
  readonly busy: boolean;
  readonly onToggleEnabled: (enabled: boolean) => void;
  readonly onChangeScope: (scope: CallbackDefaultScope) => void;
}) {
  return (
    <>
      <div className="mbot-callbacks-row">
        <div className="mbot-callbacks-row__main">
          <span className="mbot-callbacks-row__title">启用任务完成回调总开关</span>
          <span className="mbot-callbacks-row__sub">关闭后所有外部派单与扩展回调通道均不会发送通知；手动人类对话默认永不触发。</span>
        </div>
        <div className="mbot-callbacks-row__right">
          <Switch checked={props.enabled} disabled={props.busy} ariaLabel="启用任务完成回调总开关" data-testid="callbacks-master-switch" onCheckedChange={props.onToggleEnabled} />
        </div>
      </div>
      <div className="mbot-callbacks-row">
        <div className="mbot-callbacks-row__main">
          <span className="mbot-callbacks-row__title">触发范围</span>
          <span className="mbot-callbacks-row__sub">控制是否包含定时任务（Routines）；人工网页/桌面端直接发起的对话始终不触发。</span>
        </div>
        <div className="mbot-callbacks-row__right">
          <SegmentedControl size="sm" options={SCOPE_OPTIONS} value={props.defaultScope} ariaLabel="回调触发范围" onChange={props.onChangeScope} />
        </div>
      </div>
    </>
  );
}

export function CallbackGlobalCard({ settings, onSave }: CallbackGlobalCardProps) {
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const commit = async (patch: UpdateCallbackSettingsInput, toastTitle: string): Promise<void> => {
    setErrorMsg(null);
    setBusy(true);
    try { await onSave(patch); showToast({ kind: 'success', title: toastTitle }); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  return (
    <section className="mbot-callbacks-card" aria-label="全局回调策略" data-testid="callback-global-card">
      <GlobalCardHeader enabled={settings.enabled} />
      <GlobalPolicyRows
        enabled={settings.enabled}
        defaultScope={settings.defaultScope}
        busy={busy}
        onToggleEnabled={(enabled) => void commit({ enabled }, enabled ? '已开启任务完成回调' : '已关闭任务完成回调')}
        onChangeScope={(defaultScope) => {
          if (!busy && defaultScope !== settings.defaultScope) {
            void commit({ defaultScope }, defaultScope === 'api_mcp_and_routines' ? '已设为含定时任务' : '已设为仅 API / MCP 外部派单');
          }
        }}
      />
      {errorMsg ? <div className="mbot-callbacks-row"><span className="mbot-callbacks-error" role="alert">{errorMsg}</span></div> : null}
    </section>
  );
}
