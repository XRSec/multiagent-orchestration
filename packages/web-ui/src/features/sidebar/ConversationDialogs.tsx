/**
 * Purpose: Rename, Permanent Delete, Empty Trash dialogs, and collapsible TrashConversationsDrawer for Sidebar & Header.
 * Context: Implements two-stage Trash Bin (Trash -> Restore / Permanent Delete / Empty Trash) with every function <= 45 lines.
 * Exports/Usage: Export ConversationRenameDialog, ConversationDeleteDialog, ConversationEmptyTrashDialog, TrashConversationsDrawer.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, RotateCcw, Trash2 } from 'lucide-react';
import { Button, Dialog, Input } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';

interface ConversationDialogProps {
  conversation: ConversationRecord | null;
  onClose: () => void;
}

export function ConversationRenameDialog({ conversation, onClose }: ConversationDialogProps) {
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
    if (!conversation || !title.trim()) { setError('对话标题不能为空。'); return; }
    setSaving(true);
    setError(null);
    try { await daemonStore.renameConversation(conversation.id, title.trim()); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : '重命名对话失败。'); }
    finally { setSaving(false); }
  };

  return (
    <Dialog
      open={conversation !== null}
      onClose={() => !saving && onClose()}
      maxWidth="sm"
      title="重命名对话"
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={saving} onClick={onClose}>取消</Button>
          <Button type="submit" form="mbot-conv-rename-form" variant="cta" size="sm" loading={saving}>保存标题</Button>
        </>
      }
    >
      <form id="mbot-conv-rename-form" onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <Input size="md" value={title} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder="输入新的对话标题…" aria-label="对话标题" />
        {error ? <span style={{ fontSize: 12, color: 'var(--status-danger)' }}>{error}</span> : null}
      </form>
    </Dialog>
  );
}

export function ConversationDeleteDialog({ conversation, onClose }: ConversationDialogProps) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (conversation) setError(null); }, [conversation]);

  const handleConfirm = async (): Promise<void> => {
    if (!conversation) return;
    setDeleting(true);
    setError(null);
    try { await daemonStore.deleteConversation(conversation.id, { permanent: true }); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : '彻底删除对话失败。'); }
    finally { setDeleting(false); }
  };

  const isGroup = conversation?.kind === 'group';

  return (
    <Dialog
      open={conversation !== null}
      onClose={() => !deleting && onClose()}
      maxWidth="sm"
      title={isGroup ? '确认彻底删除群聊' : '确认彻底删除'}
      description={
        conversation
          ? isGroup
            ? `确定要彻底删除群聊「${conversation.title}」吗？`
            : `确定要从垃圾篓中彻底删除对话「${conversation.title}」吗？`
          : undefined
      }
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={deleting} onClick={onClose}>取消</Button>
          <Button variant="danger" size="sm" loading={deleting} onClick={() => void handleConfirm()}>
            <Trash2 size={13} /><span>{isGroup ? '彻底删除群聊' : '彻底删除'}</span>
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '12.5px', color: 'var(--text-secondary)' }}>
        <span>
          {isGroup
            ? '彻底删除后该群聊及其全部关联消息与黑板数据将被永久销毁，无法恢复。'
            : '彻底删除后该会话及其全部关联消息将被永久销毁，无法恢复。'}
        </span>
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
  const [purging, setPurging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (open) setError(null); }, [open]);

  const handlePurge = async (): Promise<void> => {
    setPurging(true);
    setError(null);
    try { await daemonStore.emptyConversationTrash(); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : '清空垃圾篓失败。'); }
    finally { setPurging(false); }
  };

  return (
    <Dialog
      open={open}
      onClose={() => !purging && onClose()}
      maxWidth="sm"
      title="确认清空垃圾篓"
      description={`确定要永久清空垃圾篓中的全部 ${trashedCount} 条对话吗？`}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={purging} onClick={onClose}>取消</Button>
          <Button variant="danger" size="sm" loading={purging} onClick={() => void handlePurge()}><Trash2 size={13} /><span>清空垃圾篓</span></Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '12.5px', color: 'var(--text-secondary)' }}>
        <span>此操作将永久销毁垃圾篓内所有会话及历史消息记录，不可撤销。</span>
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
  const [open, setOpen] = useState(false);
  if (trashedConvs.length === 0) return null;

  return (
    <section className="mbot-roster-section mbot-archived-section" aria-label="垃圾篓">
      <div className="mbot-trash-head">
        <button type="button" className="mbot-archived-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="mbot-archived-toggle__left">
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            <Trash2 size={12} aria-hidden="true" />
            <span>垃圾篓 ({trashedConvs.length})</span>
          </span>
        </button>
        <button type="button" className="mbot-trash-empty-btn" onClick={onEmptyTrash}>清空垃圾篓</button>
      </div>
      {open ? (
        <div className="mbot-conv-list">
          {trashedConvs.map((conv) => (
            <div key={conv.id} className={`mbot-trash-row${conv.id === activeConversationId ? ' mbot-trash-row--selected' : ''}`}>
              <button type="button" className="mbot-trash-row__title" onClick={() => onSelect(conv.id)} title={conv.title}>{conv.title}</button>
              <div className="mbot-trash-row__actions">
                <button type="button" className="mbot-trash-act-btn" aria-label={`还原对话 ${conv.title}`} onClick={() => void daemonStore.restoreConversation(conv.id)}><RotateCcw size={12} /><span>还原</span></button>
                <button type="button" className="mbot-trash-act-btn mbot-trash-act-btn--danger" aria-label={`彻底删除对话 ${conv.title}`} onClick={() => onPermanentDelete(conv)}><Trash2 size={12} /><span>彻底删除</span></button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
