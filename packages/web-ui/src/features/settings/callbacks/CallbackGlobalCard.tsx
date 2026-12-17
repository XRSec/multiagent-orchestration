/**
 * Purpose: Global Task Callback policy card in Settings Task Callbacks for master switch and trigger scope.
 * Context: Separates global outbound callback controls from Castor-specific endpoint configuration with instant persistence.
 * Exports/Usage: Export CallbackGlobalCard and CallbackGlobalCardProps from './CallbackGlobalCard.tsx'.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { Badge, SegmentedControl, Switch, showToast } from '../../../components/ui/index.ts';
import type { CallbackDefaultScope, CallbackSettings, UpdateCallbackSettingsInput } from '../../../types/index.ts';

export interface CallbackGlobalCardProps {
  readonly settings: CallbackSettings;
  readonly onSave: (patch: UpdateCallbackSettingsInput) => Promise<void>;
}

function GlobalCardHeader({ enabled }: { readonly enabled: boolean }) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-callbacks-card__head">
      <div className="mbot-callbacks-card__title-wrap">
        <div className="mbot-callbacks-card__title-row">
          <ShieldCheck size={15} aria-hidden="true" />
          <h3 className="mbot-callbacks-card__title">{t('callbacks.global.title')}</h3>
          <Badge tone={enabled ? 'ok' : 'neutral'} size="xs" data-testid="callbacks-master-badge">
            {enabled ? t('callbacks.global.enabledBadge') : t('callbacks.global.disabledBadge')}
          </Badge>
        </div>
        <p className="mbot-callbacks-card__desc">{t('callbacks.global.desc')}</p>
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
  const { t } = useTranslation('settings');
  const scopeOptions: ReadonlyArray<{ readonly value: CallbackDefaultScope; readonly label: string }> = [
    { value: 'api_mcp_only', label: t('callbacks.global.scopeApiMcpOnly') },
    { value: 'api_mcp_and_routines', label: t('callbacks.global.scopeWithRoutines') },
  ];
  return (
    <>
      <div className="mbot-callbacks-row">
        <div className="mbot-callbacks-row__main">
          <span className="mbot-callbacks-row__title">{t('callbacks.global.masterTitle')}</span>
          <span className="mbot-callbacks-row__sub">{t('callbacks.global.masterSub')}</span>
        </div>
        <div className="mbot-callbacks-row__right">
          <Switch checked={props.enabled} disabled={props.busy} ariaLabel={t('callbacks.global.masterAria')} data-testid="callbacks-master-switch" onCheckedChange={props.onToggleEnabled} />
        </div>
      </div>
      <div className="mbot-callbacks-row">
        <div className="mbot-callbacks-row__main">
          <span className="mbot-callbacks-row__title">{t('callbacks.global.scopeTitle')}</span>
          <span className="mbot-callbacks-row__sub">{t('callbacks.global.scopeSub')}</span>
        </div>
        <div className="mbot-callbacks-row__right">
          <SegmentedControl size="sm" options={scopeOptions} value={props.defaultScope} ariaLabel={t('callbacks.global.scopeAria')} onChange={props.onChangeScope} />
        </div>
      </div>
    </>
  );
}

export function CallbackGlobalCard({ settings, onSave }: CallbackGlobalCardProps) {
  const { t } = useTranslation('settings');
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
    <section className="mbot-callbacks-card" aria-label={t('callbacks.global.ariaLabel')} data-testid="callback-global-card">
      <GlobalCardHeader enabled={settings.enabled} />
      <GlobalPolicyRows
        enabled={settings.enabled}
        defaultScope={settings.defaultScope}
        busy={busy}
        onToggleEnabled={(enabled) => void commit({ enabled }, t(enabled ? 'callbacks.global.enabledToast' : 'callbacks.global.disabledToast'))}
        onChangeScope={(defaultScope) => {
          if (!busy && defaultScope !== settings.defaultScope) {
            void commit(
              { defaultScope },
              t(defaultScope === 'api_mcp_and_routines' ? 'callbacks.global.scopeWithRoutinesToast' : 'callbacks.global.scopeApiMcpOnlyToast'),
            );
          }
        }}
      />
      {errorMsg ? <div className="mbot-callbacks-row"><span className="mbot-callbacks-error" role="alert">{errorMsg}</span></div> : null}
    </section>
  );
}
