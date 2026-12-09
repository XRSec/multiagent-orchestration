/**
 * Purpose: Phase 1 plaintext password, 5-minute mobile pair-link generator, active remote sessions list, and Phase 2/3 future shells.
 * Context: Rendered below RemoteNetworkPanel inside RemoteAccessSettingsSection.
 * Exports/Usage: Export RemoteAuthPanel and RemoteAuthPanelProps from './RemoteAuthPanel.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts, ./remoteAccessModel.ts.
 */
import { Check, Copy, Eye, EyeOff, KeyRound, Link2, RefreshCw, Trash2, Users } from 'lucide-react';
import { Badge, Button, Input } from '../../../components/ui/index.ts';
import type { RemoteAuthSessionSummary, RemotePairCodeResponse } from '../../../types/index.ts';
import { formatSessionMetaLine, formatSessionTimestamp, summarizeDeviceAgent } from './remoteAccessModel.ts';

export interface RemoteAuthPanelProps {
  readonly passwordDraft: string;
  readonly showPassword: boolean;
  readonly copiedPassword: boolean;
  readonly savingPassword: boolean;
  readonly passwordError: string | null;
  readonly passwordFeedback: string | null;
  readonly pairBusy: boolean;
  readonly pairResult: RemotePairCodeResponse | null;
  readonly copiedPairLink: boolean;
  readonly pairError: string | null;
  readonly sessions: readonly RemoteAuthSessionSummary[];
  readonly sessionsLoading: boolean;
  readonly revokingId: string | null;
  readonly onPasswordDraftChange: (next: string) => void;
  readonly onToggleShowPassword: () => void;
  readonly onGeneratePassword: () => void;
  readonly onCopyPassword: () => void;
  readonly onSavePassword: () => void;
  readonly onGeneratePairLink: () => void;
  readonly onCopyPairLink: (link: string) => void;
  readonly onRefreshSessions: () => void;
  readonly onRevokeSession: (sessionId: string) => void;
}

function RemotePasswordActionButtons(props: RemoteAuthPanelProps) {
  return (
    <>
      <Button type="button" variant="secondary" size="sm" iconOnly aria-label={props.showPassword ? '隐藏密码' : '查看明文密码'} onClick={props.onToggleShowPassword}>
        {props.showPassword ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
      </Button>
      <Button type="button" variant="secondary" size="sm" disabled={props.savingPassword} data-testid="remote-generate-password-btn" onClick={props.onGeneratePassword}>
        <KeyRound size={13} aria-hidden="true" /><span>随机生成</span>
      </Button>
      <Button type="button" variant="secondary" size="sm" disabled={!props.passwordDraft} data-testid="remote-copy-password-btn" onClick={props.onCopyPassword}>
        {props.copiedPassword ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        <span>{props.copiedPassword ? '已复制' : '复制密码'}</span>
      </Button>
      <Button type="button" variant="cta" size="sm" disabled={props.savingPassword} loading={props.savingPassword} data-testid="remote-save-password-btn" onClick={props.onSavePassword}>
        <span>保存密码</span>
      </Button>
    </>
  );
}

function RemotePasswordSection(props: RemoteAuthPanelProps) {
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__title">远程访问密码（纯密码，无账户名）</span>
        <span className="mbot-remote-row__sub">
          本机访问免密，仅通过远程域名/反代访问时需要此密码，留空则禁止外部访问；密码以明文保存在 .mbot/settings.json。
        </span>
      </div>
      <div className="mbot-remote-inline-row">
        <Input
          type={props.showPassword ? 'text' : 'password'} size="sm" placeholder="留空表示禁用远程访问"
          value={props.passwordDraft} disabled={props.savingPassword} data-testid="remote-password-input"
          onChange={(e) => props.onPasswordDraftChange(e.target.value)}
        />
        <RemotePasswordActionButtons {...props} />
      </div>
      {props.passwordError ? <div className="mbot-remote-error" role="alert">{props.passwordError}</div> : null}
      {props.passwordFeedback ? <div className="mbot-remote-feedback" role="status">{props.passwordFeedback}</div> : null}
    </div>
  );
}

function RemotePairLinkSection(props: RemoteAuthPanelProps) {
  const displayLink = props.pairResult ? (props.pairResult.pairUrl ?? props.pairResult.pairPath) : null;
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__title">手机快捷授权登录</span>
        <span className="mbot-remote-row__sub">生成 5 分钟有效的一次性授权链接，手机浏览器打开即自动登录并写入免密 Cookie</span>
      </div>
      <div className="mbot-remote-actions-bar" style={{ justifyContent: 'flex-start' }}>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={props.pairBusy}
          data-testid="remote-generate-pair-link-btn"
          onClick={props.onGeneratePairLink}
        >
          <Link2 size={13} aria-hidden="true" />
          <span>生成 5 分钟免密链接</span>
        </Button>
      </div>
      {props.pairError ? <div className="mbot-remote-error" role="alert">{props.pairError}</div> : null}
      {displayLink && props.pairResult ? (
        <div className="mbot-remote-url-box" data-testid="remote-pair-link-result">
          <div className="mbot-remote-row__main">
            <span className="mbot-remote-row__sub">
              一次性链接（有效期至 {formatSessionTimestamp(props.pairResult.expiresAt)}）
            </span>
            <span className="mbot-remote-mono">{displayLink}</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="copy-remote-pair-link-btn"
            onClick={() => props.onCopyPairLink(displayLink)}
          >
            {props.copiedPairLink ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{props.copiedPairLink ? '已复制' : '复制链接'}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function RemoteSessionsSection(props: RemoteAuthPanelProps) {
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__title-line" style={{ justifyContent: 'space-between' }}>
        <span className="mbot-remote-row__title">已登录远程设备 ({props.sessions.length})</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          loading={props.sessionsLoading}
          onClick={props.onRefreshSessions}
        >
          <RefreshCw size={12} aria-hidden="true" />
          <span>刷新</span>
        </Button>
      </div>
      {props.sessions.length === 0 ? (
        <span className="mbot-remote-empty">当前暂无已登录的远程设备会话。</span>
      ) : (
        <div className="mbot-remote-session-list" data-testid="remote-sessions-list">
          {props.sessions.map((session) => (
            <div key={session.id} className="mbot-remote-session-item" data-testid={`remote-session-${session.id}`}>
              <div className="mbot-remote-session-item__info">
                <div className="mbot-remote-row__title-line">
                  <span className="mbot-remote-row__title">{summarizeDeviceAgent(session.userAgent)}</span>
                  {session.current ? <Badge tone="ok" size="xs">当前设备</Badge> : null}
                </div>
                <span className="mbot-remote-row__sub">{formatSessionMetaLine(session)}</span>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                loading={props.revokingId === session.id}
                data-testid={`revoke-session-${session.id}`}
                onClick={() => props.onRevokeSession(session.id)}
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>吊销</span>
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function FutureShellsSection() {
  return (
    <section className="mbot-remote-group" aria-label="多主机与协作（规划中）" data-testid="remote-future-shells">
      <h3 className="mbot-remote-group__title">多主机与协作（规划中）</h3>
      <div className="mbot-remote-list">
        <div className="mbot-remote-row" data-testid="future-shell-group-guest-invite">
          <div className="mbot-remote-row__main">
            <div className="mbot-remote-row__title-line">
              <Users size={14} aria-hidden="true" />
              <span className="mbot-remote-row__title">群聊外部访客邀请</span>
              <Badge tone="neutral" size="xs">Phase 3 · 即将支持</Badge>
            </div>
            <span className="mbot-remote-row__sub">
              生成单群限权邀请链接，邀请外部协作者加入指定群聊，无需依赖第三方云中转服务。
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

export function RemoteAuthPanel(props: RemoteAuthPanelProps) {
  return (
    <>
      <section className="mbot-remote-group" aria-label="远程密码与手机免密授权">
        <h3 className="mbot-remote-group__title">远程密码与手机免密授权</h3>
        <div className="mbot-remote-list">
          <RemotePasswordSection {...props} />
          <RemotePairLinkSection {...props} />
          <RemoteSessionsSection {...props} />
        </div>
      </section>
      <FutureShellsSection />
    </>
  );
}
