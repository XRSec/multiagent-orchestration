/**
 * Purpose: Confirmation dialogs for resetting bundled partners and deleting custom partners.
 * Context: Extracted from PartnerSettingsPanel.tsx to keep every source file comfortably within the 500-line budget.
 * Exports/Usage: Export ResetPartnerConfirmDialog and DeletePartnerConfirmDialog from './PartnerConfirmDialogs.tsx'.
 * Prerequisites: React 19, react-i18next, ../../components/ui/index.ts, ../../types/index.ts.
 */
import { useTranslation } from 'react-i18next';
import { Button, Dialog } from '../../components/ui/index.ts';
import type { RegisteredPartnerRecord } from '../../types/index.ts';

export function ResetPartnerConfirmDialog({ partner, open, saving, onClose, onConfirm }: {
  readonly partner: RegisteredPartnerRecord;
  readonly open: boolean;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const { t } = useTranslation(['partners', 'common']);
  return (
    <Dialog
      open={open}
      onClose={() => !saving && onClose()}
      title={t('panel.resetDialogTitle', { name: partner.name })}
      description={t('panel.resetDialogDescription')}
      maxWidth="sm"
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="button" variant="primary" size="sm" loading={saving} onClick={onConfirm}>{t('panel.confirmReset')}</Button>
        </div>
      }
    >
      <div className="mbot-pedit-hint">{t('panel.targetHandleHint', { id: partner.partnerId })}</div>
    </Dialog>
  );
}

export function DeletePartnerConfirmDialog({ partner, open, saving, onClose, onConfirm }: {
  readonly partner: RegisteredPartnerRecord;
  readonly open: boolean;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const { t } = useTranslation(['partners', 'common']);
  return (
    <Dialog
      open={open}
      onClose={() => !saving && onClose()}
      title={t('panel.deleteDialogTitle', { name: partner.name })}
      description={t('panel.deleteDialogDescription')}
      maxWidth="sm"
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="button" variant="danger" size="sm" disabled={saving} onClick={onConfirm}>{saving ? t('panel.deleting') : t('panel.confirmDelete')}</Button>
        </div>
      }
    >
      <div className="mbot-pedit-hint">{t('panel.targetHandleHint', { id: partner.partnerId })}</div>
    </Dialog>
  );
}
