/**
 * Purpose: Modal dialogs for Paseo-style DaemonSettingsSection (full status snapshot, idle-release editor, broker restart confirmation).
 * Context: Uses Dialog primitive with flat hairline-divided metrics and embedded IdleReleaseSettingsCard without nested card boxes.
 * Exports/Usage: Export DaemonFullStatusDialog, IdleReleaseEditDialog, DaemonBrokerRestartDialog, copyTextToClipboard.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./IdleReleaseSettingsCard.tsx, ./daemonSettingsModel.ts.
 */
import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button, Dialog } from '../../components/ui/index.ts';
import type { ConnectionStatus, DaemonHealthSnapshot, IdleReleaseSettings } from '../../types/index.ts';
import { RUNTIME_SUPERVISOR_COPY } from '../sidebar/runtimeProcessControlModel.ts';
import { IdleReleaseSettingsCard } from './IdleReleaseSettingsCard.tsx';
import {
  buildDaemonStatusSnapshotData,
  type DaemonStatusMetricRow,
} from './daemonSettingsModel.ts';

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function StatusMetricsGroup({
  heading,
  rows,
}: {
  readonly heading: string;
  readonly rows: readonly DaemonStatusMetricRow[];
}) {
  return (
    <section className="mbot-daemon-status-section">
      <h4 className="mbot-daemon-status-section__title">{heading}</h4>
      <div className="mbot-daemon-status-rows">
        {rows.map((row) => (
          <div key={row.label} className="mbot-daemon-status-row">
            <span className="mbot-daemon-status-row__label">{row.label}</span>
            <span className={`mbot-daemon-status-row__value${row.mono ? ' mbot-daemon-mono' : ''}`}>
              {row.value}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export interface DaemonFullStatusDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
  readonly latestSeq: number;
  readonly partnerCount: number;
  readonly idleRelease: IdleReleaseSettings;
}

export function DaemonFullStatusDialog(props: DaemonFullStatusDialogProps) {
  const [copied, setCopied] = useState(false);
  const snapshot = buildDaemonStatusSnapshotData({
    connectionStatus: props.connectionStatus,
    daemonBaseUrl: props.daemonBaseUrl,
    health: props.health,
    latestSeq: props.latestSeq,
    partnerCount: props.partnerCount,
    idleRelease: props.idleRelease,
  });

  const handleCopyJson = async (): Promise<void> => {
    const ok = await copyTextToClipboard(snapshot.jsonText);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      maxWidth="lg"
      title="Daemon 完整状态"
      description="查看 Daemon 网关、Harness 守护 (Broker) 与活跃会话的实时诊断快照。"
      footer={
        <>
          <Button type="button" variant="secondary" size="sm" onClick={() => void handleCopyJson()}>
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied ? '已复制 JSON' : '复制 JSON'}</span>
          </Button>
          <Button type="button" variant="cta" size="sm" onClick={props.onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="mbot-daemon-status-dialog">
        <StatusMetricsGroup heading="Daemon 网关" rows={snapshot.daemonMetrics} />
        <StatusMetricsGroup heading="Harness 守护 (Broker)" rows={snapshot.brokerMetrics} />
        <section className="mbot-daemon-status-section">
          <h4 className="mbot-daemon-status-section__title">诊断 JSON 快照</h4>
          <pre className="mbot-daemon-json-pre" data-testid="daemon-status-json">
            {snapshot.jsonText}
          </pre>
        </section>
      </div>
    </Dialog>
  );
}

export interface IdleReleaseEditDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly idleRelease: IdleReleaseSettings;
  readonly disabled?: boolean;
  readonly onUpdate: (patch: Partial<IdleReleaseSettings>) => void;
}

export function IdleReleaseEditDialog(props: IdleReleaseEditDialogProps) {
  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      maxWidth="md"
      title="释放空闲 Agent"
      description="释放仅关闭后台空闲进程以节省内存，不丢失历史；下次发消息自动 Resume 续接。"
      footer={
        <Button type="button" variant="cta" size="sm" onClick={props.onClose}>
          完成
        </Button>
      }
    >
      <IdleReleaseSettingsCard
        embedded
        idleRelease={props.idleRelease}
        disabled={props.disabled}
        onUpdate={props.onUpdate}
      />
    </Dialog>
  );
}

export interface DaemonBrokerRestartDialogProps {
  readonly open: boolean;
  readonly activeSessions: number;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function DaemonBrokerRestartDialog(props: DaemonBrokerRestartDialogProps) {
  return (
    <Dialog
      open={props.open}
      onClose={() => { if (!props.busy) props.onCancel(); }}
      maxWidth="sm"
      title={RUNTIME_SUPERVISOR_COPY.confirmDialogTitle}
      description={RUNTIME_SUPERVISOR_COPY.formatConfirmDialogDesc(props.activeSessions)}
      footer={
        <>
          <Button type="button" variant="ghost" size="sm" disabled={props.busy} onClick={props.onCancel}>
            {RUNTIME_SUPERVISOR_COPY.confirmDialogCancel}
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            data-testid="confirm-restart-broker-btn"
            loading={props.busy}
            onClick={props.onConfirm}
          >
            {RUNTIME_SUPERVISOR_COPY.confirmDialogConfirm}
          </Button>
        </>
      }
    >
      <p className="mbot-daemon-dialog-note">{RUNTIME_SUPERVISOR_COPY.confirmDialogExtraNote}</p>
    </Dialog>
  );
}
