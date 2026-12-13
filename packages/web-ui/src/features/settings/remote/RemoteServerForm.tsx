/**
 * Purpose: Controlled Add/Edit Remote HTTP Server & Pair-Link Connect form for RemoteServersPanel.
 * Context: Supports both URL + password connection and direct paste of 5-minute ?pair=<code> links on pure remote clients & desktop.
 * Exports/Usage: Export RemoteServerForm and RemoteServerFormProps.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ./remoteServersModel.ts.
 */
import type { FormEvent } from 'react';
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
  return (
    <label className="mbot-remote-form-field">
      <span className="mbot-remote-row__sub">粘贴 5 分钟免密授权链接快速连接（可选）</span>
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
          <span>配对链接连接</span>
        </Button>
      </div>
    </label>
  );
}

function RemoteServerFormFields(props: RemoteServerFormProps) {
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
          <span className="mbot-remote-row__sub">名称</span>
          <Input size="sm" placeholder="例如 Linux VPS / Mac Studio" value={props.name} disabled={busy} data-testid="remote-server-name-input" onChange={(e) => props.onNameChange(e.target.value)} />
        </label>
        <label className="mbot-remote-form-field">
          <span className="mbot-remote-row__sub">服务端 HTTP 地址</span>
          <Input size="sm" placeholder="http://100.64.0.10:4310 或 https://mbot.example.com" value={props.url} disabled={busy} data-testid="remote-server-url-input" onChange={(e) => props.onUrlChange(e.target.value)} />
        </label>
      </div>
      <label className="mbot-remote-form-field">
        <span className="mbot-remote-row__sub">访问密码（服务端设置的纯密码，可选）</span>
        <div className="mbot-remote-inline-row">
          <Input type={props.showPassword ? 'text' : 'password'} size="sm" placeholder="输入远程服务器访问密码" value={props.password} disabled={busy} data-testid="remote-server-password-input" onChange={(e) => props.onPasswordChange(e.target.value)} />
          <Button type="button" variant="secondary" size="sm" iconOnly aria-label={props.showPassword ? '隐藏访问密码' : '显示访问密码'} data-testid="remote-server-password-toggle" onClick={props.onToggleShowPassword}>
            {props.showPassword ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          </Button>
        </div>
      </label>
    </>
  );
}

function RemoteServerFormActions(props: RemoteServerFormProps) {
  const submitLabel = props.editingId ? '保存修改' : props.unconnectedPureClient ? '连接主机' : '保存服务器';
  return (
    <div className="mbot-remote-actions-bar">
      <Button type="button" variant="secondary" size="sm" loading={props.testing} disabled={props.saving || props.pairConnecting || !props.url.trim()} data-testid="remote-server-test-btn" onClick={props.onTestConnection}>
        <PlugZap size={13} aria-hidden="true" /><span>测试连接</span>
      </Button>
      <Button type="submit" variant="cta" size="sm" loading={props.saving} disabled={props.testing || props.pairConnecting || !props.url.trim()} data-testid="remote-server-save-btn">
        <Save size={13} aria-hidden="true" /><span>{submitLabel}</span>
      </Button>
    </div>
  );
}

export function RemoteServerForm(props: RemoteServerFormProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    props.onSave();
  };
  const formTitle = props.editingId
    ? '编辑远程 HTTP 服务器'
    : props.pureClient
      ? '连接主机'
      : '添加远程 HTTP 服务器';

  return (
    <form className="mbot-remote-row mbot-remote-row--column" data-testid="remote-server-form" onSubmit={handleSubmit}>
      <div className="mbot-remote-row__title-line" style={{ justifyContent: 'space-between' }}>
        <span className="mbot-remote-row__title">{formTitle}</span>
        {props.editingId ? (
          <Button type="button" variant="ghost" size="xs" data-testid="remote-server-cancel-btn" onClick={props.onCancelEdit}>
            <X size={12} aria-hidden="true" /><span>取消编辑</span>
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
