/**
 * Purpose: Rename, Permanent Delete, Empty Trash dialogs, and collapsible TrashConversationsDrawer for Sidebar & Header.
 * Context: Implements two-stage Trash Bin (Trash -> Restore / Permanent Delete / Empty Trash) with every function <= 45 lines.
 * Exports/Usage: Export ConversationRenameDialog, ConversationDeleteDialog, ConversationEmptyTrashDialog, TrashConversationsDrawer.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, RotateCcw, Trash2 } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { Button, Dialog, Input } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';

interface ConversationDialogProps {
  conversation: ConversationRecord | null;
  onClose: () => void;
}

export function ConversationRenameDialog({ conversation, onClose }: ConversationDialogProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!conversation) return;
    setTitle(conversation.title);
    setError(null);
  }, [conversation]);

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!conversation || !title.trim()) { setError(i18n.t('sidebar:dialogs.renameEmptyError')); return; }
    setSaving(true);
    setError(null);
    try { await daemonStore.renameConversation(conversation.id, title.trim()); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : i18n.t('sidebar:dialogs.renameFailed')); }
    finally { setSaving(false); }
  };

  return (
    <Dialog
      open={conversation !== null}
      onClose={() => !saving && onClose()}
      maxWidth="sm"
      title={t('sidebar:dialogs.renameTitle')}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={saving} onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" form="mbot-conv-rename-form" variant="cta" size="sm" loading={saving}>{t('sidebar:dialogs.saveTitle')}</Button>
        </>
      }
    >
      <form id="mbot-conv-rename-form" onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <Input size="md" value={title} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder={t('sidebar:dialogs.renamePlaceholder')} aria-label={t('sidebar:dialogs.renameInputAria')} />
        {error ? <span style={{ fontSize: 12, color: 'var(--status-danger)' }}>{error}</span> : null}
      </form>
    </Dialog>
  );
}

export function ConversationDeleteDialog({ conversation, onClose }: ConversationDialogProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (conversation) setError(null); }, [conversation]);

  const handleConfirm = async (): Promise<void> => {
    if (!conversation) return;
    setDeleting(true);
    setError(null);
    try { await daemonStore.deleteConversation(conversation.id, { permanent: true }); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : i18n.t('sidebar:dialogs.deleteFailed')); }
    finally { setDeleting(false); }
  };

  const isGroup = conversation?.kind === 'group';

  return (
    <Dialog
      open={conversation !== null}
      onClose={() => !deleting && onClose()}
      maxWidth="sm"
      title={t(isGroup ? 'sidebar:dialogs.deleteGroupTitle' : 'sidebar:dialogs.deleteChatTitle')}
      description={
        conversation
          ? t(isGroup ? 'sidebar:dialogs.deleteGroupDesc' : 'sidebar:dialogs.deleteChatDesc', { title: conversation.title })
          : undefined
      }
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={deleting} onClick={onClose}>{t('common:cancel')}</Button>
          <Button variant="danger" size="sm" loading={deleting} onClick={() => void handleConfirm()}>
            <Trash2 size={13} /><span>{t(isGroup ? 'sidebar:dialogs.deleteGroupBtn' : 'sidebar:dialogs.deleteChatBtn')}</span>
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '12.5px', color: 'var(--text-secondary)' }}>
        <span>{t(isGroup ? 'sidebar:dialogs.deleteGroupNote' : 'sidebar:dialogs.deleteChatNote')}</span>
        {error ? <span style={{ color: 'var(--status-danger)' }}>{error}</span> : null}
      </div>
    </Dialog>
  );
}

export function ConversationEmptyTrashDialog({
  open,
  trashedCount,
  onClose,
}: {
  open: boolean;
  trashedCount: number;
  onClose: () => void;
}) {
  const { t } = useTranslation(['sidebar', 'common']);
  const [purging, setPurging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (open) setError(null); }, [open]);

  const handlePurge = async (): Promise<void> => {
    setPurging(true);
    setError(null);
    try { await daemonStore.emptyConversationTrash(); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : i18n.t('sidebar:dialogs.emptyTrashFailed')); }
    finally { setPurging(false); }
  };

  return (
    <Dialog
      open={open}
      onClose={() => !purging && onClose()}
      maxWidth="sm"
      title={t('sidebar:dialogs.emptyTrashTitle')}
      description={t('sidebar:dialogs.emptyTrashDesc', { count: trashedCount })}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={purging} onClick={onClose}>{t('common:cancel')}</Button>
          <Button variant="danger" size="sm" loading={purging} onClick={() => void handlePurge()}><Trash2 size={13} /><span>{t('sidebar:dialogs.emptyTrashBtn')}</span></Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '12.5px', color: 'var(--text-secondary)' }}>
        <span>{t('sidebar:dialogs.emptyTrashNote')}</span>
        {error ? <span style={{ color: 'var(--status-danger)' }}>{error}</span> : null}
      </div>
    </Dialog>
  );
}

export function TrashConversationsDrawer({
  trashedConvs,
  activeConversationId,
  onSelect,
  onPermanentDelete,
  onEmptyTrash,
}: {
  trashedConvs: readonly ConversationRecord[];
  activeConversationId: string | null;
  onSelect: (id: string) => void;
  onPermanentDelete: (conv: ConversationRecord) => void;
  onEmptyTrash: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const [open, setOpen] = useState(false);
  if (trashedConvs.length === 0) return null;

  return (
    <section className="mbot-roster-section mbot-archived-section" aria-label={t('dialogs.trashAria')}>
      <div className="mbot-trash-head">
        <button type="button" className="mbot-archived-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="mbot-archived-toggle__left">
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            <Trash2 size={12} aria-hidden="true" />
            <span>{t('dialogs.trashHeader', { count: trashedConvs.length })}</span>
          </span>
        </button>
        <button type="button" className="mbot-trash-empty-btn" onClick={onEmptyTrash}>{t('dialogs.emptyTrashBtn')}</button>
      </div>
      {open ? (
        <div className="mbot-conv-list">
          {trashedConvs.map((conv) => (
            <div key={conv.id} className={`mbot-trash-row${conv.id === activeConversationId ? ' mbot-trash-row--selected' : ''}`}>
              <button type="button" className="mbot-trash-row__title" onClick={() => onSelect(conv.id)} title={conv.title}>{conv.title}</button>
              <div className="mbot-trash-row__actions">
                <button type="button" className="mbot-trash-act-btn" aria-label={t('dialogs.restoreChatAria', { title: conv.title })} onClick={() => void daemonStore.restoreConversation(conv.id)}><RotateCcw size={12} /><span>{t('dialogs.restore')}</span></button>
                <button type="button" className="mbot-trash-act-btn mbot-trash-act-btn--danger" aria-label={t('dialogs.permanentDeleteAria', { title: conv.title })} onClick={() => onPermanentDelete(conv)}><Trash2 size={12} /><span>{t('dialogs.deleteChatBtn')}</span></button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
