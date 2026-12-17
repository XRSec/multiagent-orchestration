/**
 * Purpose: Dedicated Settings tab Task Callbacks integrating CallbackGlobalCard, CastorCallbackCard, FeishuWebhookCard, ExtensibleCallbackChannelsCard, and CallbackDeliveriesCard.
 * Context: Hydrates live Daemon settings on mount and persists updates via daemonStore.saveSettings.
 * Exports/Usage: Export CallbackSettingsSection and CallbackSettingsSectionProps from './CallbackSettingsSection.tsx' or './index.ts'.
 * Prerequisites: React 19, react-i18next, ../../../api/callbackClient.ts, ../../../components/ui/index.ts, ../../../store/daemonStore.ts.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listCallbackDeliveries, retryCallbackDelivery } from '../../../api/callbackClient.ts';
import { showToast } from '../../../components/ui/index.ts';
import { i18n } from '../../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../../store/daemonStore.ts';
import type { CallbackDeliveryRecord, UpdateCallbackSettingsInput } from '../../../types/index.ts';
import { CallbackDeliveriesCard } from './CallbackDeliveriesCard.tsx';
import { CallbackGlobalCard } from './CallbackGlobalCard.tsx';
import { CastorCallbackCard } from './CastorCallbackCard.tsx';
import { ExtensibleCallbackChannelsCard } from './ExtensibleCallbackChannelsCard.tsx';
import { FeishuWebhookCard } from './FeishuWebhookCard.tsx';
import './callbackSettings.css';

export interface CallbackSettingsSectionProps {
  readonly initialDeliveries?: readonly CallbackDeliveryRecord[];
}

function upsertDeliveryRecord(
  list: readonly CallbackDeliveryRecord[],
  record: CallbackDeliveryRecord,
): CallbackDeliveryRecord[] {
  const filtered = list.filter((item) => item.id !== record.id);
  return [record, ...filtered].slice(0, 10);
}

function useInitialHydrationEffect(
  daemonBaseUrl: string,
  initialDeliveries: readonly CallbackDeliveryRecord[] | undefined,
  setDeliveries: (items: CallbackDeliveryRecord[]) => void,
  setLoading: (v: boolean) => void,
  setErrorMsg: (v: string | null) => void,
): void {
  useEffect(() => {
    if (initialDeliveries !== undefined) return;
    let cancelled = false;
    void daemonStore.hydrateSettings().catch(() => {});
    setLoading(true);
    void listCallbackDeliveries(10, { baseUrl: daemonBaseUrl })
      .then((items) => { if (!cancelled) { setDeliveries(items); setErrorMsg(null); } })
      .catch((err) => { if (!cancelled) setErrorMsg(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [daemonBaseUrl, initialDeliveries, setDeliveries, setLoading, setErrorMsg]);
}

function useCallbackDeliveriesState(
  daemonBaseUrl: string,
  initialDeliveries?: readonly CallbackDeliveryRecord[],
) {
  const [deliveries, setDeliveries] = useState<CallbackDeliveryRecord[]>(() =>
    initialDeliveries ? [...initialDeliveries] : [],
  );
  const [loading, setLoading] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useInitialHydrationEffect(daemonBaseUrl, initialDeliveries, setDeliveries, setLoading, setErrorMsg);

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true); setErrorMsg(null);
    try { setDeliveries(await listCallbackDeliveries(10, { baseUrl: daemonBaseUrl })); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setLoading(false); }
  }, [daemonBaseUrl]);

  const handleRetry = async (deliveryId: string): Promise<void> => {
    setRetryingId(deliveryId); setErrorMsg(null);
    try {
      const updated = await retryCallbackDelivery(deliveryId, { baseUrl: daemonBaseUrl });
      setDeliveries((prev) => upsertDeliveryRecord(prev, updated));
      showToast({
        kind: updated.status === 'failed' ? 'warning' : 'success',
        title: i18n.t(updated.status === 'failed' ? 'settings:callbacks.page.retryFailedToast' : 'settings:callbacks.page.retrySuccessToast'),
      });
    } catch (err) { setErrorMsg(err instanceof Error ? err.message : String(err)); }
    finally { setRetryingId(null); }
  };

  const prependDelivery = (record: CallbackDeliveryRecord): void => {
    setDeliveries((prev) => upsertDeliveryRecord(prev, record));
  };

  return { deliveries, loading, retryingId, errorMsg, refresh, handleRetry, prependDelivery };
}

export function CallbackSettingsSection({ initialDeliveries }: CallbackSettingsSectionProps) {
  const { t } = useTranslation('settings');
  const callbacks = useDaemonStore((s) => s.settings.callbacks);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const ds = useCallbackDeliveriesState(daemonBaseUrl, initialDeliveries);
  const handleSaveCallbacks = async (patch: UpdateCallbackSettingsInput): Promise<void> => { await daemonStore.saveSettings({ callbacks: patch }); };
  const handleTestCompleted = (delivery: CallbackDeliveryRecord): void => { ds.prependDelivery(delivery); void ds.refresh(); };
  return (
    <div className="mbot-callbacks-page" data-testid="callback-settings-section">
      <header className="mbot-callbacks-header">
        <h2 className="mbot-callbacks-header__title">{t('callbacks.page.title')}</h2>
        <p className="mbot-callbacks-header__sub">{t('callbacks.page.subtitle')}</p>
      </header>
      <CallbackGlobalCard settings={callbacks} onSave={handleSaveCallbacks} />
      <CastorCallbackCard settings={callbacks} daemonBaseUrl={daemonBaseUrl} autoProbe={initialDeliveries === undefined} onSave={handleSaveCallbacks} onTestCompleted={handleTestCompleted} />
      <FeishuWebhookCard channels={callbacks.channels} daemonBaseUrl={daemonBaseUrl} onSaveChannels={handleSaveCallbacks} onTestCompleted={handleTestCompleted} />
      <ExtensibleCallbackChannelsCard channels={callbacks.channels} daemonBaseUrl={daemonBaseUrl} onSaveChannels={handleSaveCallbacks} onTestCompleted={handleTestCompleted} />
      <CallbackDeliveriesCard deliveries={ds.deliveries} loading={ds.loading} retryingId={ds.retryingId} errorMsg={ds.errorMsg} onRefresh={() => void ds.refresh()} onRetry={(id) => void ds.handleRetry(id)} />
    </div>
  );
}
