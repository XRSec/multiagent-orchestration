/**
 * Purpose: Controlled Add/Edit Remote HTTP Server & Pair-Link Connect form for RemoteServersPanel.
 * Context: Supports both URL + password connection and direct paste of 5-minute ?pair=<code> links on pure remote clients & desktop.
 * Exports/Usage: Export RemoteServerForm and RemoteServerFormProps.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ./remoteServersModel.ts.
 */
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff, Link2, PlugZap, Save, X } from 'lucide-react';
import { Button, Input } from '../../../components/ui/index.ts';
import type { RemoteServerProbeResult } from './remoteServersModel.ts';

export interface RemoteServerFormProps {
  readonly editingId: string | null;
  readonly pureClient?: boolean;
  readonly unconnectedPureClient?: boolean;
  readonly name: string;
  readonly url: string;
  readonly password: string;
  readonly pairLinkInput: string;
  readonly showPassword: boolean;
  readonly testing: boolean;
  readonly saving: boolean;
  readonly pairConnecting: boolean;
  readonly formError: string | null;
  readonly probeResult: RemoteServerProbeResult | null;
  readonly onNameChange: (next: string) => void;
  readonly onUrlChange: (next: string) => void;
  readonly onPasswordChange: (next: string) => void;
  readonly onPairLinkChange: (next: string) => void;
  readonly onToggleShowPassword: () => void;
  readonly onTestConnection: () => void;
  readonly onConnectPairLink: () => void;
  readonly onSave: () => void;
  readonly onCancelEdit: () => void;
}

function PairLinkQuickConnectRow(props: {
  readonly pairLinkInput: string;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: string) => void;
  readonly onConnect: () => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <label className="mbot-remote-form-field">
      <span className="mbot-remote-row__sub">{t('remote.servers.pairLinkLabel')}</span>
      <div className="mbot-remote-inline-row">
        <Input
          size="sm"
          placeholder="http://host:7026/?pair=<code>"
          value={props.pairLinkInput}
          disabled={props.disabled}
          data-testid="remote-pair-link-input"
          onChange={(e) => props.onChange(e.target.value)}
        />
        <Button
          type="button"
          variant="cta"
          size="sm"
          loading={props.busy}
          disabled={props.disabled || !props.pairLinkInput.trim()}
          data-testid="remote-pair-connect-btn"
          onClick={props.onConnect}
        >
          <Link2 size={13} aria-hidden="true" />
          <span>{t('remote.servers.pairLinkBtn')}</span>
        </Button>
      </div>
    </label>
  );
}

function RemoteServerFormFields(props: RemoteServerFormProps) {
  const { t } = useTranslation('settings');
  const busy = props.saving || props.pairConnecting;
  return (
    <>
      {!props.editingId ? (
        <PairLinkQuickConnectRow
          pairLinkInput={props.pairLinkInput}
          busy={props.pairConnecting}
          disabled={props.saving}
          onChange={props.onPairLinkChange}
          onConnect={props.onConnectPairLink}
        />
      ) : null}
      <div className="mbot-remote-form-grid">
        <label className="mbot-remote-form-field">
          <span className="mbot-remote-row__sub">{t('remote.servers.nameLabel')}</span>
          <Input size="sm" placeholder={t('remote.servers.namePlaceholder')} value={props.name} disabled={busy} data-testid="remote-server-name-input" onChange={(e) => props.onNameChange(e.target.value)} />
        </label>
        <label className="mbot-remote-form-field">
          <span className="mbot-remote-row__sub">{t('remote.servers.urlLabel')}</span>
          <Input size="sm" placeholder={t('remote.servers.urlPlaceholder')} value={props.url} disabled={busy} data-testid="remote-server-url-input" onChange={(e) => props.onUrlChange(e.target.value)} />
        </label>
      </div>
      <label className="mbot-remote-form-field">
        <span className="mbot-remote-row__sub">{t('remote.servers.passwordLabel')}</span>
        <div className="mbot-remote-inline-row">
          <Input type={props.showPassword ? 'text' : 'password'} size="sm" placeholder={t('remote.servers.passwordPlaceholder')} value={props.password} disabled={busy} data-testid="remote-server-password-input" onChange={(e) => props.onPasswordChange(e.target.value)} />
          <Button type="button" variant="secondary" size="sm" iconOnly aria-label={props.showPassword ? t('remote.servers.hidePwdAria') : t('remote.servers.showPwdAria')} data-testid="remote-server-password-toggle" onClick={props.onToggleShowPassword}>
            {props.showPassword ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          </Button>
        </div>
      </label>
    </>
  );
}

function RemoteServerFormActions(props: RemoteServerFormProps) {
  const { t } = useTranslation('settings');
  const submitLabel = props.editingId
    ? t('remote.servers.saveEditBtn')
    : props.unconnectedPureClient
      ? t('remote.servers.connectBtn')
      : t('remote.servers.saveBtn');
  return (
    <div className="mbot-remote-actions-bar">
      <Button type="button" variant="secondary" size="sm" loading={props.testing} disabled={props.saving || props.pairConnecting || !props.url.trim()} data-testid="remote-server-test-btn" onClick={props.onTestConnection}>
        <PlugZap size={13} aria-hidden="true" /><span>{t('remote.servers.testBtn')}</span>
      </Button>
      <Button type="submit" variant="cta" size="sm" loading={props.saving} disabled={props.testing || props.pairConnecting || !props.url.trim()} data-testid="remote-server-save-btn">
        <Save size={13} aria-hidden="true" /><span>{submitLabel}</span>
      </Button>
    </div>
  );
}

export function RemoteServerForm(props: RemoteServerFormProps) {
  const { t } = useTranslation('settings');
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    props.onSave();
  };
  const formTitle = props.editingId
    ? t('remote.servers.editServerTitle')
    : props.pureClient
      ? t('remote.servers.connectHostTitle')
      : t('remote.servers.addServerTitle');

  return (
    <form className="mbot-remote-row mbot-remote-row--column" data-testid="remote-server-form" onSubmit={handleSubmit}>
      <div className="mbot-remote-row__title-line" style={{ justifyContent: 'space-between' }}>
        <span className="mbot-remote-row__title">{formTitle}</span>
        {props.editingId ? (
          <Button type="button" variant="ghost" size="xs" data-testid="remote-server-cancel-btn" onClick={props.onCancelEdit}>
            <X size={12} aria-hidden="true" /><span>{t('remote.servers.cancelEditBtn')}</span>
          </Button>
        ) : null}
      </div>
      <RemoteServerFormFields {...props} />
      {props.formError ? <div className="mbot-remote-error" role="alert">{props.formError}</div> : null}
      {props.probeResult ? (
        <div className={props.probeResult.ok ? 'mbot-remote-feedback' : 'mbot-remote-error'} role="status" data-testid="remote-server-probe-result">
          {props.probeResult.message}
        </div>
      ) : null}
      <RemoteServerFormActions {...props} />
    </form>
  );
}
