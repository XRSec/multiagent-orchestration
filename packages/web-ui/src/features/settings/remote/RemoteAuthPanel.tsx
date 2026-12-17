/**
 * Purpose: Phase 1 plaintext password, 5-minute mobile pair-link generator, active remote sessions list, and Phase 2/3 future shells.
 * Context: Rendered below RemoteNetworkPanel inside RemoteAccessSettingsSection.
 * Exports/Usage: Export RemoteAuthPanel and RemoteAuthPanelProps from './RemoteAuthPanel.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts, ./remoteAccessModel.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Eye, EyeOff, KeyRound, Link2, RefreshCw, Trash2, Users } from 'lucide-react';
import { revokeOtherRemoteSessions } from '../../../api/remoteAuthClient.ts';
import { Badge, Button, Input, showToast } from '../../../components/ui/index.ts';
import { i18n } from '../../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../../store/daemonStore.ts';

import type { RemoteAuthSessionSummary, RemotePairCodeResponse } from '../../../types/index.ts';
import { GroupGuestInviteSection } from './GroupGuestInviteSection.tsx';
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
  readonly revokingOthers?: boolean;
  readonly onPasswordDraftChange: (next: string) => void;
  readonly onToggleShowPassword: () => void;
  readonly onGeneratePassword: () => void;
  readonly onCopyPassword: () => void;
  readonly onSavePassword: () => void;
  readonly onGeneratePairLink: () => void;
  readonly onCopyPairLink: (link: string) => void;
  readonly onRefreshSessions: () => void;
  readonly onRevokeSession: (sessionId: string) => void;
  readonly onRevokeOtherSessions?: () => void;
}

function RemotePasswordActionButtons(props: RemoteAuthPanelProps) {
  const { t } = useTranslation('settings');
  return (
    <>
      <Button type="button" variant="secondary" size="sm" iconOnly aria-label={props.showPassword ? t('remote.auth.hidePwdAria') : t('remote.auth.showPwdAria')} onClick={props.onToggleShowPassword}>
        {props.showPassword ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
      </Button>
      <Button type="button" variant="secondary" size="sm" disabled={props.savingPassword} data-testid="remote-generate-password-btn" onClick={props.onGeneratePassword}>
        <KeyRound size={13} aria-hidden="true" /><span>{t('remote.auth.generateBtn')}</span>
      </Button>
      <Button type="button" variant="secondary" size="sm" disabled={!props.passwordDraft} data-testid="remote-copy-password-btn" onClick={props.onCopyPassword}>
        {props.copiedPassword ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        <span>{props.copiedPassword ? t('remote.auth.copiedBtn') : t('remote.auth.copyPwdBtn')}</span>
      </Button>
      <Button type="button" variant="cta" size="sm" disabled={props.savingPassword} loading={props.savingPassword} data-testid="remote-save-password-btn" onClick={props.onSavePassword}>
        <span>{t('remote.auth.savePwdBtn')}</span>
      </Button>
    </>
  );
}

function RemotePasswordSection(props: RemoteAuthPanelProps) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__title">{t('remote.auth.passwordTitle')}</span>
        <span className="mbot-remote-row__sub">{t('remote.auth.passwordSub')}</span>
      </div>
      <div className="mbot-remote-inline-row">
        <Input
          type={props.showPassword ? 'text' : 'password'} size="sm" placeholder={t('remote.auth.passwordPlaceholder')}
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
  const { t } = useTranslation('settings');
  const displayLink = props.pairResult ? (props.pairResult.pairUrl ?? props.pairResult.pairPath) : null;
  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__main">
        <span className="mbot-remote-row__title">{t('remote.auth.pairTitle')}</span>
        <span className="mbot-remote-row__sub">{t('remote.auth.pairSub')}</span>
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
          <span>{t('remote.auth.generatePairBtn')}</span>
        </Button>
      </div>
      {props.pairError ? <div className="mbot-remote-error" role="alert">{props.pairError}</div> : null}
      {displayLink && props.pairResult ? (
        <div className="mbot-remote-url-box" data-testid="remote-pair-link-result">
          <div className="mbot-remote-row__main">
            <span className="mbot-remote-row__sub">
              {t('remote.auth.oneTimeLinkLabel', { expiresAt: formatSessionTimestamp(props.pairResult.expiresAt) })}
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
            <span>{props.copiedPairLink ? t('remote.auth.copiedBtn') : t('remote.auth.copyLinkBtn')}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function SessionScopeBadges({ session }: { readonly session: RemoteAuthSessionSummary }) {
  const { t } = useTranslation('settings');
  const conversations = useDaemonStore((s) => s.conversations);
  if (!session.scope) return null;
  const isCollab = session.scope.role === 'collaborator';
  const matchedTitle = conversations.find((c) => c.id === session.scope!.conversationId)?.title?.trim();
  const scopeLabel = matchedTitle || session.scope.conversationId;
  return (
    <>
      <Badge tone={isCollab ? 'accent' : 'info'} size="xs" data-testid={`session-scope-role-${session.id}`}>
        {isCollab ? t('remote.auth.collabGuestBadge') : t('remote.auth.readonlyGuestBadge')}
      </Badge>
      <Badge tone="neutral" size="xs" mono={!matchedTitle} data-testid={`session-scope-conv-${session.id}`}>
        {scopeLabel}
      </Badge>
    </>
  );
}

function RemoteSessionItem(props: {
  readonly session: RemoteAuthSessionSummary;
  readonly revokingId: string | null;
  readonly onRevokeSession: (sessionId: string) => void;
}) {
  const { t } = useTranslation('settings');
  const { session } = props;
  return (
    <div className="mbot-remote-session-item" data-testid={`remote-session-${session.id}`}>
      <div className="mbot-remote-session-item__info">
        <div className="mbot-remote-row__title-line">
          <span className="mbot-remote-row__title">{summarizeDeviceAgent(session.userAgent)}</span>
          {session.current ? <Badge tone="ok" size="xs">{t('remote.auth.currentDeviceBadge')}</Badge> : null}
          <SessionScopeBadges session={session} />
        </div>
        <span className="mbot-remote-row__sub">{formatSessionMetaLine(session)}</span>
      </div>
      <Button
        type="button" variant="secondary" size="xs"
        loading={props.revokingId === session.id}
        data-testid={`revoke-session-${session.id}`}
        onClick={() => props.onRevokeSession(session.id)}
      >
        <Trash2 size={12} aria-hidden="true" />
        <span>{t('remote.auth.revokeBtn')}</span>
      </Button>
    </div>
  );
}

function RemoteSessionsSection(props: RemoteAuthPanelProps) {
  const { t } = useTranslation('settings');
  const [localRevokingOthers, setLocalRevokingOthers] = useState(false);
  const revokingOthers = props.revokingOthers ?? localRevokingOthers;
  const hasOtherSessions = props.sessions.some((session) => !session.current);
  const handleRevokeOthers = async (): Promise<void> => {
    if (props.onRevokeOtherSessions) { props.onRevokeOtherSessions(); return; }
    setLocalRevokingOthers(true);
    try {
      const res = await revokeOtherRemoteSessions(daemonStore.getState().daemonBaseUrl);
      props.onRefreshSessions();
      showToast({ kind: 'success', title: i18n.t('settings:remote.auth.revokeOthersToast', { count: res.revokedCount }) });
    } catch (err) {
      showToast({ kind: 'error', title: i18n.t('settings:remote.auth.revokeOthersFailToast'), detail: err instanceof Error ? err.message : String(err) });
    } finally { setLocalRevokingOthers(false); }
  };

  return (
    <div className="mbot-remote-row mbot-remote-row--column">
      <div className="mbot-remote-row__title-line" style={{ justifyContent: 'space-between' }}>
        <span className="mbot-remote-row__title">{t('remote.auth.sessionsTitle', { count: props.sessions.length })}</span>
        <div className="mbot-remote-row__right">
          {hasOtherSessions ? (
            <Button type="button" variant="ghost" size="xs" loading={revokingOthers} data-testid="revoke-other-sessions-btn" onClick={() => void handleRevokeOthers()}>
              <Trash2 size={12} aria-hidden="true" /><span>{t('remote.auth.revokeOthersBtn')}</span>
            </Button>
          ) : null}
          <Button type="button" variant="ghost" size="xs" loading={props.sessionsLoading} onClick={props.onRefreshSessions}>
            <RefreshCw size={12} aria-hidden="true" /><span>{t('remote.auth.refreshBtn')}</span>
          </Button>
        </div>
      </div>
      {props.sessions.length === 0 ? (
        <span className="mbot-remote-empty">{t('remote.auth.sessionsEmpty')}</span>
      ) : (
        <div className="mbot-remote-session-list" data-testid="remote-sessions-list">
          {props.sessions.map((session) => (
            <RemoteSessionItem key={session.id} session={session} revokingId={props.revokingId} onRevokeSession={props.onRevokeSession} />
          ))}
        </div>
      )}
    </div>
  );
}

function FutureShellsSection() {
  const { t } = useTranslation('settings');
  return (
    <section className="mbot-remote-group" aria-label={t('remote.auth.futureAria')} data-testid="remote-future-shells">
      <h3 className="mbot-remote-group__title">{t('remote.auth.futureTitle')}</h3>
      <div className="mbot-remote-list">
        <div className="mbot-remote-row" data-testid="future-shell-group-guest-invite">
          <div className="mbot-remote-row__main">
            <div className="mbot-remote-row__title-line">
              <Users size={14} aria-hidden="true" />
              <span className="mbot-remote-row__title">{t('remote.auth.guestInviteFutureTitle')}</span>
              <Badge tone="neutral" size="xs">{t('remote.auth.guestInviteFutureBadge')}</Badge>
            </div>
            <span className="mbot-remote-row__sub">{t('remote.auth.guestInviteFutureSub')}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

export function RemoteAuthPanel(props: RemoteAuthPanelProps) {
  const { t } = useTranslation('settings');
  return (
    <>
      <section className="mbot-remote-group" aria-label={t('remote.auth.ariaLabel')}>
        <h3 className="mbot-remote-group__title">{t('remote.auth.title')}</h3>
        <div className="mbot-remote-list">
          <RemotePasswordSection {...props} />
          <RemotePairLinkSection {...props} />
          <RemoteSessionsSection {...props} />
        </div>
      </section>
      <GroupGuestInviteSection />
      <FutureShellsSection />
    </>
  );
}
