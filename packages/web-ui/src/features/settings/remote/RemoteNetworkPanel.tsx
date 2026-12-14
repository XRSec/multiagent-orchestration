/**
 * Purpose: Phase 1 network listening, reverse-proxy Allowed Domains, and Public URL / copy-URL panel.
 * Context: Rendered as the first section of RemoteAccessSettingsSection in Paseo flat hairline style.
 * Exports/Usage: Export RemoteNetworkPanel and RemoteNetworkPanelProps from './RemoteNetworkPanel.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts, ./remoteAccessModel.ts.
 */
import { Check, Copy, ExternalLink, Plus, RefreshCw, Save, X } from 'lucide-react';
import { Button, Input, SegmentedControl, type SegmentedOption } from '../../../components/ui/index.ts';
import { DEFAULT_REMOTE_LISTEN_PORT, type RemoteBindHost } from '../../../types/index.ts';
import { isTauriDesktopRuntime, openExternalUrl } from '../../../utils/desktopBridge.ts';
import { resolveEffectiveRemoteUrl } from './remoteAccessModel.ts';

const VITE_DEV_SERVER_PORT = 15173;

const BIND_HOST_OPTIONS: readonly SegmentedOption<RemoteBindHost>[] = [
  { value: '127.0.0.1', label: '仅本机 127.0.0.1' },
  { value: '0.0.0.0', label: '所有网卡 0.0.0.0' },
];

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
  return (
    <>
      <div className="mbot-remote-row">
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__title">监听端口</span>
          <span className="mbot-remote-row__sub">HTTP / SSE 服务端口（1024–65535，默认 {DEFAULT_REMOTE_LISTEN_PORT}），修改后重启 Daemon 生效</span>
          {props.isVitePortCollision ? (
            <span className="mbot-remote-error" role="status" data-testid="remote-port-vite-warning">
              提醒：端口 {VITE_DEV_SERVER_PORT} 为本地 Vite 开发服务器默认端口，开发模式下可能产生冲突。
            </span>
          ) : null}
        </div>
        <div className="mbot-remote-row__right">
          <div className="mbot-remote-port-input">
            <Input
              type="number" min={1024} max={65535} size="sm" aria-label="监听端口"
              value={props.portInput} disabled={props.busy} data-testid="remote-listen-port-input"
              onChange={(e) => props.onPortChange(e.target.value)}
            />
          </div>
        </div>
      </div>
      <div className="mbot-remote-row">
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__title">监听地址</span>
          <span className="mbot-remote-row__sub">配合本机 FRP/Nginx/Caddy 反代建议保持 127.0.0.1；局域网直连可切 0.0.0.0</span>
        </div>
        <div className="mbot-remote-row__right" data-testid="remote-bind-host-control">
          <SegmentedControl<RemoteBindHost>
            size="sm" ariaLabel="监听地址" value={props.bindHost}
            options={BIND_HOST_OPTIONS.map((opt) => ({ ...opt, disabled: props.busy }))}
            onChange={(next) => { if (!props.busy) props.onBindHostChange(next); }}
          />
        </div>
      </div>
    </>
  );
}

function AllowedDomainsRow(props: RemoteNetworkPanelProps & { readonly busy: boolean }) {
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__title">允许域名 (Allowed Domains)</span>
        <span className="mbot-remote-row__sub">支持精确域名或通配符前缀（例如 *.example.com），防止 Host 头注入</span>
      </div>
      <div className="mbot-remote-inline-row">
        <Input
          size="sm" placeholder="例如 mbot.example.com 或 *.example.com"
          value={props.domainDraft} disabled={props.busy} data-testid="remote-allowed-domain-input"
          onChange={(e) => props.onDomainDraftChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); props.onAddDomain(); } }}
        />
        <Button
          type="button" variant="secondary" size="sm"
          disabled={props.busy || props.domainDraft.trim().length === 0}
          data-testid="remote-add-domain-btn" onClick={props.onAddDomain}
        >
          <Plus size={13} aria-hidden="true" /><span>添加域名</span>
        </Button>
      </div>
      {props.allowedDomains.length > 0 ? (
        <div className="mbot-remote-tags" data-testid="remote-allowed-domains-list">
          {props.allowedDomains.map((domain) => (
            <span key={domain} className="mbot-remote-tag">
              <span>{domain}</span>
              <button
                type="button" className="mbot-remote-tag__remove"
                aria-label={`移除域名 ${domain}`} disabled={props.busy}
                onClick={() => props.onRemoveDomain(domain)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : (
        <span className="mbot-remote-empty">尚未添加外部域名，目前仅允许回环地址访问。</span>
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
  const canOpenWeb = Boolean(onOpenWebUrl) || isTauriDesktopRuntime();
  return (
    <div className="mbot-remote-url-box">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__sub">
          {preview.isPublic ? '外部 Web 访问地址' : '当前本机 Web 访问地址（配置外部域名后自动更新）'}
        </span>
        <span className="mbot-remote-mono" data-testid="remote-effective-url">{preview.url}</span>
      </div>
      <div className="mbot-remote-server-actions">
        <Button type="button" variant="secondary" size="xs" data-testid="copy-remote-url-btn" onClick={() => onCopyRemoteUrl(preview.url)}>
          {copiedUrl ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copiedUrl ? '已复制' : '复制 URL'}</span>
        </Button>
        {canOpenWeb ? (
          <Button
            type="button" variant="secondary" size="xs" data-testid="open-remote-web-ui-btn"
            onClick={() => (onOpenWebUrl ? onOpenWebUrl(preview.url) : void openExternalUrl(preview.url))}
          >
            <ExternalLink size={12} aria-hidden="true" />
            <span>打开网页版</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function PublicUrlAndActionsRows(props: RemoteNetworkPanelProps & { readonly busy: boolean; readonly effectivePort: number }) {
  const preview = resolveEffectiveRemoteUrl({ publicBaseUrl: props.publicBaseUrl, listenPort: props.effectivePort });
  return (
    <>
      <div className="mbot-remote-row mbot-remote-row--column">
        <div className="mbot-remote-row__main">
          <span className="mbot-remote-row__title">外部访问域名 (Public URL)</span>
          <span className="mbot-remote-row__sub">用于生成复制链接与手机 5 分钟免密授权地址；反代上游请指向 127.0.0.1:{props.effectivePort}</span>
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
            <Save size={13} aria-hidden="true" /><span>保存监听设置</span>
          </Button>
          <Button type="button" variant="cta" size="sm" disabled={props.busy} loading={props.restarting} data-testid="remote-save-and-restart-btn" onClick={props.onSaveAndRestart}>
            <RefreshCw size={13} aria-hidden="true" /><span>保存并重启 Daemon</span>
          </Button>
        </div>
      </div>
    </>
  );
}

export function RemoteNetworkPanel(props: RemoteNetworkPanelProps) {
  const defaultPort =
    typeof props.fallbackPort === 'number' && props.fallbackPort >= 1024 && props.fallbackPort <= 65_535
      ? props.fallbackPort
      : DEFAULT_REMOTE_LISTEN_PORT;
  const parsedPort = /^\d+$/.test(props.portInput.trim()) ? Number(props.portInput.trim()) : defaultPort;
  const effectivePort = parsedPort >= 1024 && parsedPort <= 65_535 ? parsedPort : defaultPort;
  const isVitePortCollision = effectivePort === VITE_DEV_SERVER_PORT;
  const busy = props.saving || props.restarting;
  return (
    <section className="mbot-remote-group" aria-label="监听与反代域名">
      <h3 className="mbot-remote-group__title">监听与反代域名</h3>
      <div className="mbot-remote-list">
        <PortAndBindHostRows {...props} busy={busy} isVitePortCollision={isVitePortCollision} />
        <AllowedDomainsRow {...props} busy={busy} />
        <PublicUrlAndActionsRows {...props} busy={busy} effectivePort={effectivePort} />
      </div>
    </section>
  );
}
