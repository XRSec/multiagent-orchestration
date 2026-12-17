/**
 * Purpose: Phase 1 network listening, reverse-proxy Allowed Domains, and Public URL / copy-URL panel.
 * Context: Rendered as the first section of RemoteAccessSettingsSection in Paseo flat hairline style.
 * Exports/Usage: Export RemoteNetworkPanel and RemoteNetworkPanelProps from './RemoteNetworkPanel.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts, ./remoteAccessModel.ts.
 */
import { useTranslation } from 'react-i18next';
import { Check, Copy, ExternalLink, Plus, RefreshCw, Save, X } from 'lucide-react';
import { Button, Input, SegmentedControl, type SegmentedOption } from '../../../components/ui/index.ts';
import { DEFAULT_REMOTE_LISTEN_PORT, type RemoteBindHost } from '../../../types/index.ts';
import { isTauriDesktopRuntime, openExternalUrl } from '../../../utils/desktopBridge.ts';
import { resolveEffectiveRemoteUrl } from './remoteAccessModel.ts';

const VITE_DEV_SERVER_PORT = 15173;

export interface RemoteNetworkPanelProps {
  readonly portInput: string;
  readonly fallbackPort?: number;
  readonly bindHost: RemoteBindHost;
  readonly allowedDomains: readonly string[];
  readonly domainDraft: string;
  readonly publicBaseUrl: string;
  readonly copiedUrl: boolean;
  readonly saving: boolean;
  readonly restarting: boolean;
  readonly networkError: string | null;
  readonly networkFeedback: string | null;
  readonly onPortChange: (next: string) => void;
  readonly onBindHostChange: (next: RemoteBindHost) => void;
  readonly onDomainDraftChange: (next: string) => void;
  readonly onAddDomain: () => void;
  readonly onRemoveDomain: (domain: string) => void;
  readonly onPublicBaseUrlChange: (next: string) => void;
  readonly onCopyRemoteUrl: (url: string) => void;
  readonly onOpenWebUrl?: (url: string) => void;
  readonly onSaveNetwork: () => void;
  readonly onSaveAndRestart: () => void;
}

function PortAndBindHostRows(props: RemoteNetworkPanelProps & { readonly busy: boolean; readonly isVitePortCollision: boolean }) {
  const { t } = useTranslation('settings');
  const bindHostOptions: readonly SegmentedOption<RemoteBindHost>[] = [
    { value: '127.0.0.1', label: t('remote.network.bindLocal') },
    { value: '0.0.0.0', label: t('remote.network.bindAll') },
  ];
  return (
    <>
      <div className="mbot-remote-row">
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__title">{t('remote.network.listenPortTitle')}</span>
          <span className="mbot-remote-row__sub">{t('remote.network.listenPortSub', { port: DEFAULT_REMOTE_LISTEN_PORT })}</span>
          {props.isVitePortCollision ? (
            <span className="mbot-remote-error" role="status" data-testid="remote-port-vite-warning">
              {t('remote.network.viteWarning', { port: VITE_DEV_SERVER_PORT })}
            </span>
          ) : null}
        </div>
        <div className="mbot-remote-row__right">
          <div className="mbot-remote-port-input">
            <Input
              type="number" min={1024} max={65535} size="sm" aria-label={t('remote.network.listenPortAria')}
              value={props.portInput} disabled={props.busy} data-testid="remote-listen-port-input"
              onChange={(e) => props.onPortChange(e.target.value)}
            />
          </div>
        </div>
      </div>
      <div className="mbot-remote-row">
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__title">{t('remote.network.bindHostTitle')}</span>
          <span className="mbot-remote-row__sub">{t('remote.network.bindHostSub')}</span>
        </div>
        <div className="mbot-remote-row__right" data-testid="remote-bind-host-control">
          <SegmentedControl<RemoteBindHost>
            size="sm" ariaLabel={t('remote.network.bindHostAria')} value={props.bindHost}
            options={bindHostOptions.map((opt) => ({ ...opt, disabled: props.busy }))}
            onChange={(next) => { if (!props.busy) props.onBindHostChange(next); }}
          />
        </div>
      </div>
    </>
  );
}

function AllowedDomainsRow(props: RemoteNetworkPanelProps & { readonly busy: boolean }) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__title">{t('remote.network.allowedDomainsTitle')}</span>
        <span className="mbot-remote-row__sub">{t('remote.network.allowedDomainsSub')}</span>
      </div>
      <div className="mbot-remote-inline-row">
        <Input
          size="sm" placeholder={t('remote.network.allowedDomainsPlaceholder')}
          value={props.domainDraft} disabled={props.busy} data-testid="remote-allowed-domain-input"
          onChange={(e) => props.onDomainDraftChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); props.onAddDomain(); } }}
        />
        <Button
          type="button" variant="secondary" size="sm"
          disabled={props.busy || props.domainDraft.trim().length === 0}
          data-testid="remote-add-domain-btn" onClick={props.onAddDomain}
        >
          <Plus size={13} aria-hidden="true" /><span>{t('remote.network.addDomainBtn')}</span>
        </Button>
      </div>
      {props.allowedDomains.length > 0 ? (
        <div className="mbot-remote-tags" data-testid="remote-allowed-domains-list">
          {props.allowedDomains.map((domain) => (
            <span key={domain} className="mbot-remote-tag">
              <span>{domain}</span>
              <button
                type="button" className="mbot-remote-tag__remove"
                aria-label={t('remote.network.removeDomainAria', { domain })} disabled={props.busy}
                onClick={() => props.onRemoveDomain(domain)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : (
        <span className="mbot-remote-empty">{t('remote.network.allowedDomainsEmpty')}</span>
      )}
    </div>
  );
}

function RemoteUrlPreviewBox({
  preview,
  copiedUrl,
  onCopyRemoteUrl,
  onOpenWebUrl,
}: {
  readonly preview: { readonly isPublic: boolean; readonly url: string };
  readonly copiedUrl: boolean;
  readonly onCopyRemoteUrl: (url: string) => void;
  readonly onOpenWebUrl?: (url: string) => void;
}) {
  const { t } = useTranslation('settings');
  const canOpenWeb = Boolean(onOpenWebUrl) || isTauriDesktopRuntime();
  return (
    <div className="mbot-remote-url-box">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__sub">
          {preview.isPublic ? t('remote.network.previewPublicLabel') : t('remote.network.previewLocalLabel')}
        </span>
        <span className="mbot-remote-mono" data-testid="remote-effective-url">{preview.url}</span>
      </div>
      <div className="mbot-remote-server-actions">
        <Button type="button" variant="secondary" size="xs" data-testid="copy-remote-url-btn" onClick={() => onCopyRemoteUrl(preview.url)}>
          {copiedUrl ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copiedUrl ? t('remote.network.copiedBtn') : t('remote.network.copyUrlBtn')}</span>
        </Button>
        {canOpenWeb ? (
          <Button
            type="button" variant="secondary" size="xs" data-testid="open-remote-web-ui-btn"
            onClick={() => (onOpenWebUrl ? onOpenWebUrl(preview.url) : void openExternalUrl(preview.url))}
          >
            <ExternalLink size={12} aria-hidden="true" />
            <span>{t('remote.network.openWebBtn')}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function PublicUrlAndActionsRows(props: RemoteNetworkPanelProps & { readonly busy: boolean; readonly effectivePort: number }) {
  const { t } = useTranslation('settings');
  const preview = resolveEffectiveRemoteUrl({ publicBaseUrl: props.publicBaseUrl, listenPort: props.effectivePort });
  return (
    <>
      <div className="mbot-remote-row mbot-remote-row--column">
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__title">{t('remote.network.publicUrlLabel')}</span>
          <span className="mbot-remote-row__sub">{t('remote.network.publicUrlSub', { port: props.effectivePort })}</span>
        </div>
        <Input
          size="sm" placeholder="https://mbot.example.com"
          value={props.publicBaseUrl} disabled={props.busy} data-testid="remote-public-url-input"
          onChange={(e) => props.onPublicBaseUrlChange(e.target.value)}
        />
        <RemoteUrlPreviewBox
          preview={preview} copiedUrl={props.copiedUrl}
          onCopyRemoteUrl={props.onCopyRemoteUrl} onOpenWebUrl={props.onOpenWebUrl}
        />
      </div>
      <div className="mbot-remote-row mbot-remote-row--column">
        {props.networkError ? <div className="mbot-remote-error" role="alert">{props.networkError}</div> : null}
        {props.networkFeedback ? <div className="mbot-remote-feedback" role="status">{props.networkFeedback}</div> : null}
        <div className="mbot-remote-actions-bar">
          <Button type="button" variant="secondary" size="sm" disabled={props.busy} loading={props.saving} data-testid="remote-save-network-btn" onClick={props.onSaveNetwork}>
            <Save size={13} aria-hidden="true" /><span>{t('remote.network.saveNetworkBtn')}</span>
          </Button>
          <Button type="button" variant="cta" size="sm" disabled={props.busy} loading={props.restarting} data-testid="remote-save-and-restart-btn" onClick={props.onSaveAndRestart}>
            <RefreshCw size={13} aria-hidden="true" /><span>{t('remote.network.saveRestartBtn')}</span>
          </Button>
        </div>
      </div>
    </>
  );
}

export function RemoteNetworkPanel(props: RemoteNetworkPanelProps) {
  const { t } = useTranslation('settings');
  const defaultPort =
    typeof props.fallbackPort === 'number' && props.fallbackPort >= 1024 && props.fallbackPort <= 65_535
      ? props.fallbackPort
      : DEFAULT_REMOTE_LISTEN_PORT;
  const parsedPort = /^\d+$/.test(props.portInput.trim()) ? Number(props.portInput.trim()) : defaultPort;
  const effectivePort = parsedPort >= 1024 && parsedPort <= 65_535 ? parsedPort : defaultPort;
  const isVitePortCollision = effectivePort === VITE_DEV_SERVER_PORT;
  const busy = props.saving || props.restarting;
  return (
    <section className="mbot-remote-group" aria-label={t('remote.network.ariaLabel')}>
      <h3 className="mbot-remote-group__title">{t('remote.network.title')}</h3>
      <div className="mbot-remote-list">
        <PortAndBindHostRows {...props} busy={busy} isVitePortCollision={isVitePortCollision} />
        <AllowedDomainsRow {...props} busy={busy} />
        <PublicUrlAndActionsRows {...props} busy={busy} effectivePort={effectivePort} />
      </div>
    </section>
  );
}
