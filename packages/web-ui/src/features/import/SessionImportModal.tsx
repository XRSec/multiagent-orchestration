/**
 * Purpose: Cindy-style SessionImportModal wrapping the shared SessionImportPanelBody and ImportBatchFooterBar.
 * Context: Controlled via daemonStore.importModalOpen (with optional prop overrides) and mounted in App.tsx.
 * Exports/Usage: Export SessionImportModal and SessionImportModalProps from './SessionImportModal.tsx' or './index.ts'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SessionImportPanel.tsx.
 */
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  ImportBatchFooterBar,
  SessionImportPanelBody,
  useSessionImportController,
} from './SessionImportPanel.tsx';
import './importModal.css';

export interface SessionImportModalProps {
  open?: boolean;
  onClose?: () => void;
}

export function SessionImportModal({ open: openProp, onClose: onCloseProp }: SessionImportModalProps = {}) {
  const { t } = useTranslation('partners');
  const storeOpen = useDaemonStore((s) => s.importModalOpen);
  const isOpen = openProp ?? storeOpen;
  const closeModal = useCallback(
    () => (onCloseProp ? onCloseProp() : daemonStore.setImportModalOpen(false)),
    [onCloseProp],
  );
  const controller = useSessionImportController(isOpen, closeModal);
  const { ctl, busy, allVisibleSelected, executeImport } = controller;

  return (
    <Dialog
      open={isOpen}
      onClose={closeModal}
      maxWidth="xl"
      title={t('import.modalTitle')}
      description={t('import.modalDescription')}
      footer={
        <ImportBatchFooterBar
          visibleUnimportedCount={ctl.visibleUnimported.length}
          selectedCount={ctl.selectedCandidates.length}
          allVisibleSelected={allVisibleSelected}
          executing={ctl.importExecuting}
          busy={busy}
          onToggleSelectAll={() => ctl.toggleGroupKeys(ctl.visibleUnimported.map((c) => c.key), !allVisibleSelected)}
          onClose={closeModal}
          onExecuteBatch={() => void executeImport(ctl.selectedCandidates)}
        />
      }
    >
      <SessionImportPanelBody controller={controller} />
    </Dialog>
  );
}
