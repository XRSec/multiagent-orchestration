/**
 * Purpose: Root remote-access authentication gate with zero local friction, ?pair=<code> mobile auto-redeem, and password-only login form.
 * Context: Wraps <App /> in main.tsx so remote browsers authenticate before bootstrapping SSE/API while local & Tauri desktop launch immediately.
 * Exports/Usage: Export RemoteLoginGate and pure URL/location/error helpers from './RemoteLoginGate.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/remoteAuthClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts.
 */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Eye, EyeOff, Lock, RefreshCw } from 'lucide-react';
import { DaemonApiError } from '../../api/daemonClient.ts';
import {
  fetchRemoteAuthStatus,
  loginWithRemotePassword,
  redeemRemotePairCode,
} from '../../api/remoteAuthClient.ts';
import { Button, Input } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { RemoteAuthStatusResponse } from '../../types/index.ts';
import { getDesktopStatus, isTauriDesktopRuntime } from '../../utils/desktopBridge.ts';
import './remoteLoginGate.css';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1', 'tauri.localhost']);

export interface BrowserLocationLike {
  readonly protocol?: string;
  readonly hostname?: string;
  readonly search?: string;
  readonly href?: string;
}

export interface RemoteLoginGateProps {
  readonly children: ReactNode;
  readonly initialStatus?: RemoteAuthStatusResponse | null;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
}

export function isLoopbackBrowserLocation(loc?: BrowserLocationLike | null): boolean {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : null);
  if (!target) return true;
  if (target.protocol === 'tauri:') return true;
  const host = (target.hostname ?? '').trim().toLowerCase();
  return !host || LOOPBACK_HOSTNAMES.has(host);
}

export function extractPairCodeFromSearch(search: string): string | null {
  const raw = new URLSearchParams(search).get('pair');
  const trimmed = raw?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

export function stripPairParamFromUrl(href: string): string {
  try {
    const parsed = new URL(href);
    parsed.searchParams.delete('pair');
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

export function resolveRemoteLoginErrorCopy(code: string | null, fallback?: string): string {
  if (code === 'INVALID_PASSWORD') return '密码不正确，请检查后重试。';
  if (code === 'RATE_LIMITED') return '尝试次数过多，请稍后再试。';
  if (code === 'REMOTE_PASSWORD_NOT_SET') return '主机尚未设置远程访问密码，请先在本机「设置 → 远程访问」中配置密码。';
  if (code === 'INVALID_PAIR_CODE') return '免密授权链接无效或已过期，请在主机重新生成或直接输入密码登录。';
  return fallback || '登录失败，请确认网络连接后重试。';
}

function resolveInitialGatePhase(initialStatus?: RemoteAuthStatusResponse | null): 'unlocked' | 'checking' | 'locked' {
  if (initialStatus) {
    return initialStatus.isLocal || initialStatus.authenticated ? 'unlocked' : 'locked';
  }
  if (typeof window === 'undefined') return 'unlocked';
  const hasPair = extractPairCodeFromSearch(window.location.search) !== null;
  if (!hasPair && (isTauriDesktopRuntime() || isLoopbackBrowserLocation(window.location))) {
    return 'unlocked';
  }
  return 'checking';
}

function clearPairCodeFromAddressBar(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const cleaned = stripPairParamFromUrl(window.location.href);
  window.history.replaceState(null, '', cleaned);
}

async function syncDesktopDaemonUrlIfNeeded(): Promise<void> {
  if (!isTauriDesktopRuntime()) return;
  const status = await getDesktopStatus();
  if (!status?.daemonUrl) return;
  const current = daemonStore.getState().daemonBaseUrl;
  if (current !== status.daemonUrl) {
    await daemonStore.setDaemonBaseUrl(status.daemonUrl);
  }
}

function RemotePasswordForm(props: {
  readonly password: string;
  readonly showPassword: boolean;
  readonly submitting: boolean;
  readonly errorText: string | null;
  readonly onPasswordChange: (next: string) => void;
  readonly onToggleShowPassword: () => void;
  readonly onSubmit: (event: FormEvent) => void;
}) {
  return (
    <form className="mbot-auth-form" onSubmit={props.onSubmit} data-testid="remote-login-form">
      <div className="mbot-auth-field">
        <label className="mbot-auth-label" htmlFor="mbot-remote-password-input">访问密码</label>
        <div className="mbot-auth-password-wrap">
          <Input
            id="mbot-remote-password-input" type={props.showPassword ? 'text' : 'password'}
            autoComplete="current-password" autoFocus placeholder="请输入远程访问密码"
            value={props.password} disabled={props.submitting} data-testid="remote-login-password-input"
            onChange={(e) => props.onPasswordChange(e.target.value)}
          />
          <Button type="button" variant="secondary" size="md" iconOnly aria-label={props.showPassword ? '隐藏密码' : '显示密码'} onClick={props.onToggleShowPassword}>
            {props.showPassword ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
          </Button>
        </div>
      </div>
      {props.errorText ? <div className="mbot-auth-error" role="alert" data-testid="remote-login-error">{props.errorText}</div> : null}
      <Button type="submit" variant="cta" size="md" disabled={props.submitting || props.password.length === 0} loading={props.submitting} data-testid="remote-login-submit">
        <Lock size={14} aria-hidden="true" /><span>登录</span>
      </Button>
      <p className="mbot-auth-hint">登录成功后将在本设备保持 30 天免密状态；本机回环访问始终无需密码。</p>
    </form>
  );
}

function RemotePasswordLoginCard(props: {
  readonly passwordConfigured: boolean;
  readonly password: string;
  readonly showPassword: boolean;
  readonly submitting: boolean;
  readonly errorText: string | null;
  readonly onPasswordChange: (next: string) => void;
  readonly onToggleShowPassword: () => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onRetryStatus: () => void;
}) {
  return (
    <div className="mbot-auth-shell" data-testid="remote-login-gate">
      <div className="mbot-auth-card">
        <div className="mbot-auth-brand">
          <span className="mbot-auth-emblem" aria-hidden="true">M</span>
          <div className="mbot-auth-brand__text">
            <h1 className="mbot-auth-title">MBot 远程访问</h1>
            <p className="mbot-auth-subtitle">输入远程访问密码以进入工作台</p>
          </div>
        </div>
        {!props.passwordConfigured ? (
          <>
            <div className="mbot-auth-notice" role="status" data-testid="remote-password-not-set">
              尚未设置远程访问密码。为保障主机安全，请先在本机「设置 → 远程访问」配置密码后再通过外部域名访问。
            </div>
            <Button variant="secondary" size="md" onClick={props.onRetryStatus}>
              <RefreshCw size={14} aria-hidden="true" /><span>重新检测状态</span>
            </Button>
          </>
        ) : (
          <RemotePasswordForm
            password={props.password} showPassword={props.showPassword} submitting={props.submitting}
            errorText={props.errorText} onPasswordChange={props.onPasswordChange}
            onToggleShowPassword={props.onToggleShowPassword} onSubmit={props.onSubmit}
          />
        )}
      </div>
    </div>
  );
}

async function tryRedeemPairCodeFromLocation(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{ attempted: boolean; unlocked: boolean; error: string | null }> {
  if (typeof window === 'undefined') return { attempted: false, unlocked: false, error: null };
  const pairCode = extractPairCodeFromSearch(window.location.search);
  if (!pairCode) return { attempted: false, unlocked: false, error: null };
  try {
    await redeemRemotePairCode(baseUrl, pairCode, fetchImpl);
    clearPairCodeFromAddressBar();
    return { attempted: true, unlocked: true, error: null };
  } catch (err) {
    clearPairCodeFromAddressBar();
    const code = err instanceof DaemonApiError ? err.code : null;
    return { attempted: true, unlocked: false, error: resolveRemoteLoginErrorCopy(code, err instanceof Error ? err.message : undefined) };
  }
}

async function submitRemotePassword(
  baseUrl: string,
  password: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await loginWithRemotePassword(baseUrl, password, fetchImpl);
    return { ok: true };
  } catch (err) {
    const code = err instanceof DaemonApiError ? err.code : null;
    return { ok: false, error: resolveRemoteLoginErrorCopy(code, err instanceof Error ? err.message : undefined) };
  }
}

function useRemoteGateController(
  initialStatus: RemoteAuthStatusResponse | null | undefined,
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
) {
  const [phase, setPhase] = useState<'unlocked' | 'checking' | 'locked'>(() => resolveInitialGatePhase(initialStatus));
  const [status, setStatus] = useState<RemoteAuthStatusResponse | null>(initialStatus ?? null);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const checkRemoteStatus = async (allowPairRedeem: boolean): Promise<void> => {
    setErrorText(null);
    if (allowPairRedeem) {
      const redeem = await tryRedeemPairCodeFromLocation(baseUrl, fetchImpl);
      if (redeem.unlocked) { setPhase('unlocked'); return; }
      if (redeem.error) setErrorText(redeem.error);
    }
    try {
      const nextStatus = await fetchRemoteAuthStatus(baseUrl, fetchImpl);
      setStatus(nextStatus);
      setPhase(nextStatus.isLocal || nextStatus.authenticated ? 'unlocked' : 'locked');
    } catch {
      const local = isLoopbackBrowserLocation();
      setPhase(local ? 'unlocked' : 'locked');
      if (!local) setErrorText('无法连接 MBot Daemon，请检查反代配置或稍后重试。');
    }
  };

  useEffect(() => {
    void syncDesktopDaemonUrlIfNeeded();
    if (initialStatus === undefined && phase !== 'unlocked') void checkRemoteStatus(true);
  }, []);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true); setErrorText(null);
    const res = await submitRemotePassword(baseUrl, password, fetchImpl);
    setSubmitting(false);
    if (res.ok) { setPassword(''); setPhase('unlocked'); } else setErrorText(res.error);
  };

  return { phase, status, password, setPassword, showPassword, toggleShowPassword: () => setShowPassword((p) => !p), submitting, errorText, checkRemoteStatus, handleSubmit };
}

export function RemoteLoginGate({ children, initialStatus, baseUrl, fetchImpl }: RemoteLoginGateProps) {
  const resolvedBaseUrl = baseUrl ?? daemonStore.getState().daemonBaseUrl;
  const ctrl = useRemoteGateController(initialStatus, resolvedBaseUrl, fetchImpl);
  if (ctrl.phase === 'unlocked') return <>{children}</>;
  if (ctrl.phase === 'checking') {
    return (
      <div className="mbot-auth-shell" data-testid="remote-login-checking">
        <div className="mbot-auth-card"><div className="mbot-auth-checking">正在校验远程访问状态...</div></div>
      </div>
    );
  }
  return (
    <RemotePasswordLoginCard
      passwordConfigured={ctrl.status ? ctrl.status.passwordConfigured : true}
      password={ctrl.password} showPassword={ctrl.showPassword} submitting={ctrl.submitting} errorText={ctrl.errorText}
      onPasswordChange={ctrl.setPassword} onToggleShowPassword={ctrl.toggleShowPassword}
      onSubmit={(ev) => void ctrl.handleSubmit(ev)} onRetryStatus={() => void ctrl.checkRemoteStatus(false)}
    />
  );
}
