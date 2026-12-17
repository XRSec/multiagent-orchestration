/**
 * Purpose: Upgraded Daemon & Broker health diagnostics modal reusing DaemonBrokerDiagnosticsPanel.
 * Context: Preserves 100% of modal exports and behavior while sharing metrics & URL configuration with SettingsView.
 * Exports/Usage: Export DaemonHealthDialog and DaemonHealthDialogProps.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./DaemonBrokerDiagnosticsPanel.tsx.
 */
import { useTranslation } from 'react-i18next';
import '../../i18n/index.ts';
import { Button, Dialog } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { resolveBrokerHealth } from '../../types/index.ts';
import { formatDaemonExampleUrl } from '../settings/daemonSettingsModel.ts';
import { HealthMetricsBody, useDaemonUrlForm } from './DaemonBrokerDiagnosticsPanel.tsx';
import { Input } from '../../components/ui/index.ts';

export interface DaemonHealthDialogProps {
  open: boolean;
  onClose: () => void;
}

export function DaemonHealthDialog({ open, onClose }: DaemonHealthDialogProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const latestSeq = useDaemonStore((s) => s.latestSeq);
  const partners = useDaemonStore((s) => s.partners);
  const lastError = useDaemonStore((s) => s.lastError);
  const configuredPort = useDaemonStore((s) => s.settings.remoteAccess?.listenPort);
  const form = useDaemonUrlForm(daemonBaseUrl, open, onClose);
  const bannerError = form.formError ?? resolveBrokerHealth(health).error ?? lastError;
  const exampleUrl = formatDaemonExampleUrl(health, configuredPort);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="lg"
      title={t('sidebar:diagnostics.modalTitle')}
      description={t('sidebar:diagnostics.modalDesc')}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common:close')}</Button>
          <Button variant="secondary" size="sm" loading={form.submitting} onClick={() => void form.reconnect()}>{t('sidebar:diagnostics.reconnectNow')}</Button>
          <Button type="submit" form="mbot-daemon-url-modal-form" variant="cta" size="sm" loading={form.submitting}>{t('sidebar:diagnostics.saveAndConnect')}</Button>
        </>
      }
    >
      <HealthMetricsBody
        connectionStatus={connectionStatus} health={health} latestSeq={latestSeq}
        partnerCount={partners.length} daemonBaseUrl={daemonBaseUrl}
      />
      {bannerError ? <div className="mbot-sidebar-error" role="alert">{bannerError}</div> : null}
      <form id="mbot-daemon-url-modal-form" className="mbot-sidebar-form" onSubmit={(e) => void form.applyUrl(e)}>
        <div className="mbot-sidebar-field">
          <label htmlFor="mbot-daemon-url-input" className="mbot-sidebar-field__label">{t('sidebar:diagnostics.customUrlLabel')}</label>
          <Input
            id="mbot-daemon-url-input" size="md" value={form.urlInput}
            onChange={(e) => form.setUrlInput(e.target.value)}
            placeholder={t('sidebar:diagnostics.customUrlPlaceholder', { exampleUrl })}
          />
        </div>
      </form>
    </Dialog>
  );
}
