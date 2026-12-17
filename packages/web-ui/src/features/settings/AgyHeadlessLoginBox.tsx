/**
 * Purpose: Headless (`agy login --no-browser`) authorization-code OAuth login panel for Antigravity multi-account pool.
 * Context: Rendered inside AgyAccountsSection.tsx for SSH, container, and remote browser environments without local OAuth callback listeners.
 * Exports/Usage: Export AgyHeadlessLoginBox and AgyHeadlessLoginBoxProps from './AgyHeadlessLoginBox.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../utils/clipboard.ts.
 */
import { useState } from 'react';
import { Check, Copy, ExternalLink, Terminal, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { AntigravityHeadlessLoginStatus } from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';

export interface AgyHeadlessLoginBoxProps {
  readonly open: boolean;
  readonly status: AntigravityHeadlessLoginStatus | null;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSuccess: (message: string) => void;
  readonly onError: (message: string) => void;
}

const STAGE_KEY_MAP: Record<NonNullable<AntigravityHeadlessLoginStatus['stage']>, 'starting' | 'awaitingCode' | 'exchanging' | 'verifying'> = {
  starting: 'starting',
  'awaiting-code': 'awaitingCode',
  exchanging: 'exchanging',
  verifying: 'verifying',
};

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  return Boolean(raw && /^https?:\/\//i.test(raw.trim()));
}

async function runGuardedAction(
  setSubmitting: (v: boolean) => void,
  onError: (msg: string) => void,
  fallbackErr: string,
  work: () => Promise<void>,
): Promise<void> {
  setSubmitting(true);
  try { await work(); }
  catch (err) { onError(err instanceof Error ? err.message : fallbackErr); }
  finally { setSubmitting(false); }
}

function useHeadlessLoginController(props: AgyHeadlessLoginBoxProps) {
  const [labelInput, setLabelInput] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleStart = () => runGuardedAction(setSubmitting, props.onError, i18n.t('providers:agy.headless.startFailed'), async () => {
    if (!daemonStore.startAntigravityHeadlessLogin) return;
    await daemonStore.startAntigravityHeadlessLogin(labelInput.trim() ? { label: labelInput.trim() } : undefined);
  });

  const handleComplete = () => runGuardedAction(setSubmitting, props.onError, i18n.t('providers:agy.headless.completeFailed'), async () => {
    const code = codeInput.trim();
    if (!code || !daemonStore.completeAntigravityHeadlessLogin) return;
    const sessionId = props.status?.sessionId ?? undefined;
    const res = await daemonStore.completeAntigravityHeadlessLogin({ ...(sessionId ? { sessionId } : {}), code });
    setCodeInput('');
    setLabelInput('');
    props.onSuccess(i18n.t('providers:agy.headless.completed', { name: res.account.email ?? res.account.label }));
    props.onClose();
  });

  const handleCancel = () => runGuardedAction(setSubmitting, props.onError, i18n.t('providers:agy.headless.cancelFailed'), async () => {
    await daemonStore.cancelAntigravityHeadlessLogin?.();
    setCodeInput('');
    props.onClose();
  });

  const handleCopyUrl = async (): Promise<void> => {
    if (!props.status?.authUrl || !(await copyTextToClipboard(props.status.authUrl))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return { labelInput, setLabelInput, codeInput, setCodeInput, submitting, copied, handleStart, handleComplete, handleCancel, handleCopyUrl };
}

function HeadlessAuthUrlBox({
  authUrl, copied, onCopy,
}: { readonly authUrl: string; readonly copied: boolean; readonly onCopy: () => void }) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-headless-url">
      <div className="mbot-agy-headless-url__head">
        <span>{t('agy.headless.step1Title')}</span>
        <div className="mbot-agy-headless-url__tools">
          <Button type="button" variant="ghost" size="xs" onClick={onCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? t('common.actions.copied') : t('agy.headless.copyLink')}</span>
          </Button>
          {isSafeHttpUrl(authUrl) ? (
            <a href={authUrl} target="_blank" rel="noopener noreferrer" className="mbot-agy-card__verify-link">
              <span>{t('agy.headless.openAuthPage')}</span><ExternalLink size={11} />
            </a>
          ) : null}
        </div>
      </div>
      <code className="mbot-agy-headless-url__code">{authUrl}</code>
    </div>
  );
}

function HeadlessStartStep({
  labelInput, busy, submitting, onChangeLabel, onStart,
}: {
  readonly labelInput: string; readonly busy: boolean; readonly submitting: boolean;
  readonly onChangeLabel: (val: string) => void; readonly onStart: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <>
      <p className="mbot-agy-headless-box__hint">{t('agy.headless.hint')}</p>
      <Input size="sm" value={labelInput} onChange={(e) => onChangeLabel(e.target.value)} placeholder={t('agy.headless.labelPlaceholder')} aria-label={t('agy.headless.labelAria')} />
      <div className="mbot-agy-batch-box__actions">
        <Button type="button" variant="cta" size="sm" loading={submitting} disabled={busy || submitting} onClick={onStart}>
          <Terminal size={13} /><span>{t('agy.headless.generateLink')}</span>
        </Button>
      </div>
    </>
  );
}

function HeadlessSubmitCodeStep({
  authUrl, codeInput, copied, busy, submitting, onChangeCode, onCopy, onCancel, onSubmit,
}: {
  readonly authUrl: string; readonly codeInput: string; readonly copied: boolean;
  readonly busy: boolean; readonly submitting: boolean;
  readonly onChangeCode: (val: string) => void; readonly onCopy: () => void;
  readonly onCancel: () => void; readonly onSubmit: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <>
      <HeadlessAuthUrlBox authUrl={authUrl} copied={copied} onCopy={onCopy} />
      <Input
        size="sm" value={codeInput} onChange={(e) => onChangeCode(e.target.value)}
        placeholder={t('agy.headless.codePlaceholder')}
        aria-label={t('agy.headless.codeAria')}
        onKeyDown={(e) => { if (e.key === 'Enter' && codeInput.trim()) onSubmit(); }}
      />
      <div className="mbot-agy-batch-box__actions">
        <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={onCancel}>
          <X size={12} /><span>{t('agy.pool.cancelSignIn')}</span>
        </Button>
        <Button type="button" variant="cta" size="sm" loading={submitting} disabled={busy || submitting || !codeInput.trim()} onClick={onSubmit}>
          <Check size={13} /><span>{t('agy.headless.submitCode')}</span>
        </Button>
      </div>
    </>
  );
}

export function AgyHeadlessLoginBox(props: AgyHeadlessLoginBoxProps) {
  const { t } = useTranslation('providers');
  const ctrl = useHeadlessLoginController(props);
  if (!props.open) return null;
  const authUrl = props.status?.authUrl ?? null;
  const stageLabel = props.status?.stage ? t(`agy.headless.stages.${STAGE_KEY_MAP[props.status.stage]}`) : null;
  const hasActiveAuthUrl = Boolean(props.status?.running && authUrl);

  return (
    <div className="mbot-agy-headless-box" data-testid="agy-headless-login-box">
      <div className="mbot-agy-batch-box__head">
        <span className="mbot-eng-import-box__title">
          <Terminal size={13} /><span>{t('agy.headless.title')}</span>
          {stageLabel ? <Badge tone="info" size="xs">{stageLabel}</Badge> : null}
        </span>
        <Button type="button" variant="ghost" size="xs" disabled={ctrl.submitting} onClick={() => (props.status?.running ? void ctrl.handleCancel() : props.onClose())}>
          <X size={12} /><span>{props.status?.running ? t('common.actions.cancel') : t('common.actions.collapse')}</span>
        </Button>
      </div>
      {props.status?.lastError ? <div className="mbot-eng-feedback mbot-eng-feedback--danger">{props.status.lastError}</div> : null}
      {hasActiveAuthUrl && authUrl ? (
        <HeadlessSubmitCodeStep
          authUrl={authUrl} codeInput={ctrl.codeInput} copied={ctrl.copied} busy={props.busy} submitting={ctrl.submitting}
          onChangeCode={ctrl.setCodeInput} onCopy={() => void ctrl.handleCopyUrl()} onCancel={() => void ctrl.handleCancel()} onSubmit={() => void ctrl.handleComplete()}
        />
      ) : (
        <HeadlessStartStep labelInput={ctrl.labelInput} busy={props.busy} submitting={ctrl.submitting} onChangeLabel={ctrl.setLabelInput} onStart={() => void ctrl.handleStart()} />
      )}
    </div>
  );
}
