/**
 * Purpose: React 19 ErrorBoundary component isolating render faults with in-place retry and full-page reload actions.
 * Context: Used as both root shell boundary (main.tsx) and workspace pane boundary (App.tsx) with resetKey auto-recovery.
 * Exports/Usage: Export WorkbenchErrorBoundary and WorkbenchErrorBoundaryProps from './WorkbenchErrorBoundary.tsx' or './index.ts'.
 * Prerequisites: React 19, ./Button.tsx, ./errorBoundary.css (zero icon-library dependency for crash-safe fallback rendering).
 */
import React, { type ErrorInfo, type ReactNode } from 'react';
import { i18n } from '../../i18n/index.ts';
import { Button } from './Button.tsx';
import './errorBoundary.css';

const ReactComponentBase: typeof React.Component =
  React.Component ??
  (class StubComponent {
    props: unknown;
    constructor(props: unknown) {
      this.props = props;
    }
  } as unknown as typeof React.Component);

function BoundaryAlertIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

function BoundaryRetryIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

function BoundaryReloadIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </svg>
  );
}

export interface WorkbenchErrorBoundaryProps {
  readonly scope?: 'root' | 'workspace';
  readonly resetKey?: string | number | null;
  readonly title?: string;
  readonly description?: string;
  readonly onError?: (error: Error, info: ErrorInfo) => void;
  readonly onReset?: () => void;
  readonly onReload?: () => void;
  readonly children?: ReactNode;
}

interface WorkbenchErrorBoundaryState {
  readonly error: Error | null;
}

export function formatBoundaryErrorSummary(error: Error): string {
  const name = error.name?.trim() || 'RenderError';
  const msg = error.message?.trim() || i18n.t('common:errorBoundary.unknownRenderError');
  const combined = msg.startsWith(name) ? msg : `${name}: ${msg}`;
  return combined.length > 280 ? `${combined.slice(0, 277)}...` : combined;
}

export class WorkbenchErrorBoundary extends ReactComponentBase<
  WorkbenchErrorBoundaryProps,
  WorkbenchErrorBoundaryState
> {
  state: WorkbenchErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): WorkbenchErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const scope = this.props.scope ?? 'workspace';
    console.error(`[MBot][ErrorBoundary:${scope}]`, error, info.componentStack);
    this.props.onError?.(error, info);
  }

  componentDidUpdate(prevProps: WorkbenchErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private readonly handleRetry = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  private readonly handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children ?? null;
    const scope = this.props.scope ?? 'workspace';
    const title = this.props.title ?? i18n.t(scope === 'root' ? 'common:errorBoundary.rootTitle' : 'common:errorBoundary.workspaceTitle');
    const description =
      this.props.description ??
      i18n.t(scope === 'root' ? 'common:errorBoundary.rootDescription' : 'common:errorBoundary.workspaceDescription');
    return (
      <div className="mbot-error-boundary" data-scope={scope} role="alert" aria-live="assertive">
        <div className="mbot-error-boundary__card">
          <div className="mbot-error-boundary__header">
            <span className="mbot-error-boundary__badge" aria-hidden="true">
              <BoundaryAlertIcon />
            </span>
            <div className="mbot-error-boundary__titles">
              <h2 className="mbot-error-boundary__title">{title}</h2>
              <p className="mbot-error-boundary__desc">{description}</p>
            </div>
          </div>
          <pre className="mbot-error-boundary__summary">{formatBoundaryErrorSummary(error)}</pre>
          <div className="mbot-error-boundary__actions">
            <Button variant="primary" size="sm" onClick={this.handleRetry}>
              <BoundaryRetryIcon />
              <span>{i18n.t('common:errorBoundary.retryRender')}</span>
            </Button>
            <Button variant="secondary" size="sm" onClick={this.handleReload}>
              <BoundaryReloadIcon />
              <span>{i18n.t('common:errorBoundary.reloadPage')}</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
