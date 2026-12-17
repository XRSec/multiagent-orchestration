/**
 * Purpose: Cindy-style right slide-over single-partner settings drawer 100% reusing PartnerSettingsPanel.
 * Context: Mounted at App root so clicking a partner config icon keeps the active chat mounted underneath.
 * Exports/Usage: Export PartnerSettingsDrawer from './PartnerSettingsDrawer.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./PartnerSettingsPanel.tsx.
 */
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, X } from 'lucide-react';
import { Badge, Button, showToast } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { resolvePartnerDisplayName } from '../../utils/partnerDisplayName.ts';
import type { PartnerDetailRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { CreatePartnerDialog } from './CreatePartnerDialog.tsx';
import { isDefaultPartnerId } from './partnerEditorModel.ts';
import {
  closePartnerSettingsDrawer,
  getPartnerDrawerId,
  openPartnerInHub,
  openPartnerSettingsDrawer,
  subscribePartnerDrawer,
} from './partnerNavTarget.ts';
import { PartnerSettingsPanel } from './PartnerSettingsPanel.tsx';
import { openPartnerDedicatedChat, usePartnerDetailLoader } from './PartnersView.tsx';
import './partnerEditor.css';
import './partners.css';
import './partnerDrawer.css';

function usePartnerDrawerEscape(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('.mbot-modal-scrim')) return;
      event.preventDefault();
      closePartnerSettingsDrawer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);
}

function resolveDrawerPartner(
  partners: readonly RegisteredPartnerRecord[],
  partnerId: string | null,
): RegisteredPartnerRecord | null {
  if (!partnerId) return null;
  const exact = partners.find((p) => p.partnerId === partnerId);
  if (exact) return exact;
  if (isDefaultPartnerId(partnerId)) {
    return partners.find((p) => isDefaultPartnerId(p.partnerId)) ?? null;
  }
  return null;
}

function PartnerDrawerHeader({
  titleId,
  displayName,
  displayTag,
  onOpenHub,
}: {
  titleId: string;
  displayName: string;
  displayTag: string;
  onOpenHub: () => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <header className="mbot-partner-drawer__header">
      <div className="mbot-partner-drawer__title-group">
        <h2 id={titleId} className="mbot-partner-drawer__title">{displayName}</h2>
        <Badge tone="outline" size="xs" mono>@{displayTag}</Badge>
      </div>
      <div className="mbot-partner-drawer__actions">
        <button
          type="button"
          className="mbot-partner-drawer__hub-link"
          data-testid="partner-drawer-open-hub"
          onClick={onOpenHub}
        >
          <ExternalLink size={12} aria-hidden="true" />
          <span>{t('drawer.openInHub')}</span>
        </button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t('drawer.closeAria')}
          onClick={closePartnerSettingsDrawer}
        >
          <X size={15} aria-hidden="true" />
        </Button>
      </div>
    </header>
  );
}

function usePartnerDrawerController(drawerPartnerId: string) {
  const { t } = useTranslation('partners');
  const partners = useDaemonStore((s) => s.partners);
  const conversations = useDaemonStore((s) => s.conversations);
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const [reloading, setReloading] = useState(false);
  const [cloneSource, setCloneSource] = useState<PartnerDetailRecord | null>(null);

  const partner = useMemo(() => resolveDrawerPartner(partners, drawerPartnerId), [partners, drawerPartnerId]);
  const targetId = partner?.partnerId ?? drawerPartnerId;
  const { detail, loading, reloadDetail } = usePartnerDetailLoader(targetId);

  const handleReload = async (): Promise<void> => {
    setReloading(true);
    try {
      await daemonStore.reloadPartners();
      await reloadDetail();
      showToast({ kind: 'success', title: t('drawer.toastRefreshed') });
    } catch (err) {
      showToast({ kind: 'error', title: t('drawer.toastReloadFailed'), detail: err instanceof Error ? err.message : String(err) });
    } finally {
      setReloading(false);
    }
  };

  const handleOpenChat = async (target: RegisteredPartnerRecord): Promise<void> => {
    if (target.guideOnly) return;
    try {
      await openPartnerDedicatedChat(conversations, defaultCwd, target);
      closePartnerSettingsDrawer();
    } catch (err) {
      showToast({ kind: 'error', title: t('drawer.toastOpenChatFailed'), detail: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaved = async (savedId: string): Promise<void> => {
    await reloadDetail();
    showToast({ kind: 'success', title: t('drawer.toastSaved', { name: resolvePartnerDisplayName(savedId, daemonStore.getState().partners) }) });
  };
  const handleDeleted = (deletedId: string): void => {
    const label = resolvePartnerDisplayName(deletedId, daemonStore.getState().partners, partner?.name);
    closePartnerSettingsDrawer();
    showToast({ kind: 'success', title: t('drawer.toastDeleted', { name: label }) });
  };

  return {
    partner, targetId, detail, loading, reloading,
    cloneSource, setCloneSource, handleReload, handleOpenChat, handleSaved, handleDeleted,
  };
}

export interface PartnerSettingsDrawerProps {
  docked?: boolean;
}

function PartnerDrawerBody({
  titleId,
  displayName,
  displayTag,
  ctrl,
}: {
  titleId: string;
  displayName: string;
  displayTag: string;
  ctrl: ReturnType<typeof usePartnerDrawerController>;
}) {
  return (
    <>
      <PartnerDrawerHeader titleId={titleId} displayName={displayName} displayTag={displayTag} onOpenHub={() => openPartnerInHub(ctrl.targetId)} />
      <div className="mbot-partner-drawer__body">
        <PartnerSettingsPanel
          partner={ctrl.partner}
          detail={ctrl.detail}
          loading={ctrl.loading}
          reloading={ctrl.reloading}
          onReload={() => void ctrl.handleReload()}
          onOpenDedicatedChat={(target) => void ctrl.handleOpenChat(target)}
          onClonePartner={(d) => ctrl.setCloneSource(d)}
          onSaved={ctrl.handleSaved}
          onDeleted={ctrl.handleDeleted}
        />
      </div>
    </>
  );
}

function PartnerDrawerContent({ drawerPartnerId, docked }: { drawerPartnerId: string; docked: boolean }) {
  const { t } = useTranslation('partners');
  const titleId = useId();
  const ctrl = usePartnerDrawerController(drawerPartnerId);
  const displayName = ctrl.partner?.name || drawerPartnerId;
  const displayTag = isDefaultPartnerId(ctrl.targetId) ? 'default' : ctrl.targetId;
  const cloneDialog = (
    <CreatePartnerDialog
      open={ctrl.cloneSource !== null}
      cloneSource={ctrl.cloneSource}
      onClose={() => ctrl.setCloneSource(null)}
      onCreated={(newId) => { ctrl.setCloneSource(null); openPartnerSettingsDrawer(newId); showToast({ kind: 'success', title: t('drawer.toastCreated', { name: resolvePartnerDisplayName(newId, daemonStore.getState().partners) }) }); }}
    />
  );

  if (docked) {
    return (
      <>
        <div className="mbot-partner-drawer-panel mbot-partner-drawer-panel--docked" aria-labelledby={titleId} data-testid="partner-settings-drawer">
          <PartnerDrawerBody titleId={titleId} displayName={displayName} displayTag={displayTag} ctrl={ctrl} />
        </div>
        {cloneDialog}
      </>
    );
  }

  return (
    <div
      className="mbot-drawer-scrim"
      style={{ justifyContent: 'flex-end' }}
      data-testid="partner-settings-drawer-scrim"
      onClick={(event) => { if (event.target === event.currentTarget) closePartnerSettingsDrawer(); }}
    >
      <aside className="mbot-drawer-panel mbot-partner-drawer-panel" role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="partner-settings-drawer">
        <PartnerDrawerBody titleId={titleId} displayName={displayName} displayTag={displayTag} ctrl={ctrl} />
      </aside>
      {cloneDialog}
    </div>
  );
}

export function PartnerSettingsDrawer({ docked = false }: PartnerSettingsDrawerProps = {}) {
  const drawerPartnerId = useSyncExternalStore(
    subscribePartnerDrawer,
    getPartnerDrawerId,
    getPartnerDrawerId,
  );
  usePartnerDrawerEscape(drawerPartnerId !== null && !docked);

  if (!drawerPartnerId) return null;
  return <PartnerDrawerContent key={drawerPartnerId} drawerPartnerId={drawerPartnerId} docked={docked} />;
}
