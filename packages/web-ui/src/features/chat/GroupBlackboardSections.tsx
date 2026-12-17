/**
 * Purpose: Modular subcomponents for GroupBlackboardDrawer (DigestCard, EntryStreamRow, Digests/Entries sections).
 * Context: Keeps GroupBlackboardDrawer.tsx concise and every function <= 50 lines.
 * Exports/Usage: Export BlackboardTopBar, BlackboardDigestsSection, and BlackboardEntriesSection.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts.
 */
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, Ban, ChevronDown, ChevronRight, Layers, Pencil, Plus, Sparkles } from 'lucide-react';
import { Badge, Button, Input, Textarea } from '../../components/ui/index.ts';
import { formatLocaleTime } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { resolvePartnerDisplayName } from '../../utils/partnerDisplayName.ts';
import type {
  BlackboardDigestRecord,
  BlackboardEntryPayload,
  BlackboardEntryRecord,
  BlackboardScopeType,
  BlackboardWatermark,
} from '../../types/index.ts';

function DigestEditForm({
  keyId,
  initialContent,
  busy,
  onSave,
  onCancel,
}: {
  keyId: string;
  initialContent: string;
  busy: boolean;
  onSave: (nextContent: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const [draftContent, setDraftContent] = useState(initialContent);
  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!draftContent.trim()) return;
    await onSave(draftContent.trim());
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="mbot-bb-section">
      <Textarea rows={2} value={draftContent} onChange={(e) => setDraftContent(e.target.value)} aria-label={t('chat:blackboard.editDigestAria', { keyId })} />
      <div className="mbot-bb-digest-card__actions">
        <Button type="submit" variant="cta" size="xs" loading={busy}>{t('chat:blackboard.confirmSupersede')}</Button>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>{t('common:cancel')}</Button>
      </div>
    </form>
  );
}

function DigestCardHeader({ digest, isRevoked }: { digest: BlackboardDigestRecord; isRevoked: boolean }) {
  const { t } = useTranslation('chat');
  const scopeTone = digest.scopeType === 'global' ? 'info' : digest.scopeType === 'workspace' ? 'accent' : 'neutral';
  const scopeLabel = digest.scopeType === 'global' ? 'Global' : digest.scopeType === 'workspace' ? t('blackboard.scopeWorkspace') : 'Group';
  return (
    <div className="mbot-bb-digest-card__head">
      <span className="mbot-bb-digest-card__key">{digest.keyId}</span>
      <div className="mbot-bb-digest-card__badges">
        <Badge tone={scopeTone} size="xs" title={digest.workspaceRoot ?? undefined}>
          {scopeLabel}
        </Badge>
        {digest.status ? <Badge tone={isRevoked ? 'warn' : 'ok'} size="xs">{digest.status}</Badge> : null}
      </div>
    </div>
  );
}

function DigestCard({
  digest,
  busy,
  onSupersede,
  onRevoke,
}: {
  digest: BlackboardDigestRecord;
  busy: boolean;
  onSupersede: (d: BlackboardDigestRecord, nextContent: string) => Promise<void>;
  onRevoke: (d: BlackboardDigestRecord) => Promise<void>;
}) {
  const { t } = useTranslation('chat');
  const [editing, setEditing] = useState(false);
  const isRevoked = digest.status === 'revoked' || digest.status === 'superseded';

  return (
    <article className={`mbot-bb-digest-card${isRevoked ? ' mbot-bb-digest-card--revoked' : ''}`}>
      <DigestCardHeader digest={digest} isRevoked={isRevoked} />
      {editing ? (
        <DigestEditForm
          keyId={digest.keyId}
          initialContent={digest.content}
          busy={busy}
          onSave={async (next) => { await onSupersede(digest, next); setEditing(false); }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          <div className="mbot-bb-digest-card__body">{digest.content}</div>
          {!isRevoked ? (
            <div className="mbot-bb-digest-card__actions">
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => setEditing(true)}><Pencil size={11} /><span>{t('blackboard.editSupersede')}</span></Button>
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => void onRevoke(digest)}><Ban size={11} /><span>{t('blackboard.revoke')}</span></Button>
            </div>
          ) : null}
        </>
      )}
    </article>
  );
}

function EntryRichDetails({ payload }: { payload: BlackboardEntryPayload | null | undefined }) {
  const { t } = useTranslation('chat');
  if (!payload) return null;
  const userText = payload.userRequest?.raw;
  const companionText = payload.companionUnderstanding?.normalized ?? payload.companionUnderstanding?.inferredIntent;
  const replyText = payload.botReply?.summary;
  if (!userText && !companionText && !replyText) return null;

  return (
    <div className="mbot-bb-entry__rich">
      {userText ? (
        <div className="mbot-bb-entry__rich-row">
          <span className="mbot-bb-entry__rich-label">{t('blackboard.userRequest')}</span>
          <span className="mbot-bb-entry__rich-val">{userText}</span>
        </div>
      ) : null}
      {companionText ? (
        <div className="mbot-bb-entry__rich-row">
          <span className="mbot-bb-entry__rich-label">{t('blackboard.companionUnderstanding')}</span>
          <span className="mbot-bb-entry__rich-val">{companionText}</span>
        </div>
      ) : null}
      {replyText ? (
        <div className="mbot-bb-entry__rich-row">
          <span className="mbot-bb-entry__rich-label">{t('blackboard.botReply')}</span>
          <span className="mbot-bb-entry__rich-val">{replyText}</span>
        </div>
      ) : null}
    </div>
  );
}

function EntryStreamHeader({ entry }: { entry: BlackboardEntryRecord }) {
  const { t } = useTranslation('chat');
  const partners = useDaemonStore((s) => s.partners);
  const topicLabel = entry.topic ?? entry.payload?.topic;
  const seqLabel = entry.partnerId ? `E-${entry.seq} · ${resolvePartnerDisplayName(entry.partnerId, partners)}` : `E-${entry.seq}`;
  const timeLabel = formatLocaleTime(entry.createdAt, { hour: '2-digit', minute: '2-digit' });

  return (
    <div className="mbot-bb-entry__head">
      <div className="mbot-bb-entry__meta">
        <span className="mbot-bb-entry__seq">{seqLabel}</span>
        {topicLabel ? <Badge tone="info" size="xs">{topicLabel}</Badge> : null}
        {entry.affairId ? <Badge tone="outline" size="xs" mono>{entry.affairId}</Badge> : null}
      </div>
      <div className="mbot-bb-digest-card__badges">
        {entry.archived ? <Badge tone="outline" size="xs">{t('blackboard.archived')}</Badge> : null}
        <span>{timeLabel}</span>
      </div>
    </div>
  );
}

function EntryExpandedBody({ files, raw }: { files?: readonly string[]; raw?: unknown }) {
  const hasFiles = (files?.length ?? 0) > 0;
  const hasRaw = raw !== undefined && raw !== null;

  return (
    <div>
      {hasFiles ? <div className="mbot-bb-entry__pre">{files!.join('\n')}</div> : null}
      {hasRaw ? <pre className="mbot-bb-entry__pre">{JSON.stringify(raw, null, 2)}</pre> : null}
    </div>
  );
}

function EntryStreamDetails({ files, raw }: { files?: readonly string[]; raw?: unknown }) {
  const [expanded, setExpanded] = useState(false);
  const fileCount = files?.length ?? 0;
  const hasFiles = fileCount > 0;
  const hasRaw = raw !== undefined && raw !== null;
  if (!hasFiles && !hasRaw) return null;
  const toggleLabel = hasFiles ? `files (${fileCount})` : 'raw details';

  return (
    <div className="mbot-bb-entry__details">
      <button
        type="button"
        className="mbot-header-icon-btn"
        style={{ width: 'auto', height: 'auto', padding: '2px 4px', fontSize: 11, gap: 4 }}
        onClick={() => setExpanded((v) => !v)}
      >
        {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        <span>{toggleLabel}</span>
      </button>
      {expanded ? <EntryExpandedBody files={files} raw={raw} /> : null}
    </div>
  );
}

function EntryStreamRow({ entry }: { entry: BlackboardEntryRecord }) {
  const replySummary = entry.payload?.botReply?.summary;
  const showSummary = Boolean(entry.summary && entry.summary !== replySummary);

  return (
    <article className="mbot-bb-entry">
      <EntryStreamHeader entry={entry} />
      {showSummary ? <div className="mbot-bb-entry__summary">{entry.summary}</div> : null}
      <EntryRichDetails payload={entry.payload} />
      <EntryStreamDetails files={entry.files} raw={entry.raw} />
    </article>
  );
}

export function BlackboardTopBar({
  watermark,
  compacting,
  onCompact,
}: {
  watermark: BlackboardWatermark;
  compacting: boolean;
  onCompact: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-bb-topbar">
      <div className="mbot-bb-watermark">
        <Badge tone="info" size="sm">E-WaterMark {watermark.activeEntries}/{watermark.highWatermark}</Badge>
        <Badge tone="outline" size="sm">Epoch {watermark.leaseEpoch}</Badge>
      </div>
      <Button variant="cta" size="sm" loading={compacting} onClick={onCompact}>
        <Sparkles size={13} />
        <span>{t('blackboard.compactBtn')}</span>
      </Button>
    </div>
  );
}

function AddDigestForm({
  busy,
  onAdd,
  onCancel,
}: {
  busy: boolean;
  onAdd: (scopeType: BlackboardScopeType, keyId: string, content: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const [scopeType, setScopeType] = useState<BlackboardScopeType>('group');
  const [keyId, setKeyId] = useState('');
  const [content, setContent] = useState('');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!keyId.trim() || !content.trim()) return;
    if (await onAdd(scopeType, keyId.trim(), content.trim())) {
      setKeyId('');
      setContent('');
    }
  };

  return (
    <form className="mbot-bb-add-form" onSubmit={(e) => void handleSubmit(e)}>
      <div className="mbot-bb-add-form__row">
        <select className="mbot-bb-select" aria-label={t('chat:blackboard.scopeAria')} value={scopeType} onChange={(e) => setScopeType(e.target.value as BlackboardScopeType)}>
          <option value="group">Group (S/U)</option>
          <option value="workspace">{t('chat:blackboard.scopeOptWorkspace')}</option>
          <option value="global">Global (G)</option>
        </select>
        <Input size="sm" placeholder={t('chat:blackboard.keyIdPlaceholder')} aria-label={t('chat:blackboard.keyIdAria')} value={keyId} onChange={(e) => setKeyId(e.target.value)} />
      </div>
      <Textarea rows={2} placeholder={t('chat:blackboard.contentPlaceholder')} aria-label={t('chat:blackboard.contentAria')} value={content} onChange={(e) => setContent(e.target.value)} />
      <div className="mbot-bb-digest-card__actions">
        <Button type="submit" variant="cta" size="xs" loading={busy}>{t('chat:blackboard.saveCard')}</Button>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>{t('common:cancel')}</Button>
      </div>
    </form>
  );
}

export function BlackboardDigestsSection({
  digests,
  busy,
  onAdd,
  onSupersede,
  onRevoke,
}: {
  digests: readonly BlackboardDigestRecord[];
  busy: boolean;
  onAdd: (scopeType: BlackboardScopeType, keyId: string, content: string) => Promise<boolean>;
  onSupersede: (d: BlackboardDigestRecord, nextContent: string) => Promise<void>;
  onRevoke: (d: BlackboardDigestRecord) => Promise<void>;
}) {
  const { t } = useTranslation('chat');
  const [adding, setAdding] = useState(false);

  return (
    <section className="mbot-bb-section" aria-label={t('blackboard.digestsAria')}>
      <div className="mbot-bb-section__head">
        <span className="mbot-bb-section__title">
          <Layers size={13} style={{ marginRight: 5, verticalAlign: '-2px' }} />
          {t('blackboard.digestsTitle', { count: digests.length })}
        </span>
        <Button variant="secondary" size="xs" onClick={() => setAdding((v) => !v)}>
          <Plus size={12} /><span>{t('blackboard.addCard')}</span>
        </Button>
      </div>
      {adding ? (
        <AddDigestForm
          busy={busy}
          onAdd={async (scope, key, text) => {
            const ok = await onAdd(scope, key, text);
            if (ok) setAdding(false);
            return ok;
          }}
          onCancel={() => setAdding(false)}
        />
      ) : null}
      <div className="mbot-bb-digests-list">
        {digests.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('blackboard.noDigests')}</div>
        ) : (
          digests.map((d) => <DigestCard key={`${d.scopeType}:${d.keyId}`} digest={d} busy={busy} onSupersede={onSupersede} onRevoke={onRevoke} />)
        )}
      </div>
    </section>
  );
}

export function BlackboardEntriesSection({
  visibleEntries,
  loading,
  includeArchived,
  hasMore,
  totalEntries,
  onToggleArchived,
  onLoadMore,
}: {
  visibleEntries: readonly BlackboardEntryRecord[];
  loading: boolean;
  includeArchived: boolean;
  hasMore: boolean;
  totalEntries: number;
  onToggleArchived: (next: boolean) => void;
  onLoadMore: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <section className="mbot-bb-section" aria-label={t('blackboard.entriesAria')}>
      <div className="mbot-bb-section__head">
        <span className="mbot-bb-section__title">{t('blackboard.entriesTitle', { count: visibleEntries.length })}</span>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--text-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={includeArchived} onChange={(e) => onToggleArchived(e.target.checked)} />
          <Archive size={11} /><span>{t('blackboard.includeArchived')}</span>
        </label>
      </div>
      <div className="mbot-bb-entries-list">
        {loading && visibleEntries.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('blackboard.loadingEntries')}</div>
        ) : visibleEntries.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('blackboard.noEntries')}</div>
        ) : (
          visibleEntries.map((entry) => <EntryStreamRow key={entry.seq} entry={entry} />)
        )}
      </div>
      {hasMore && totalEntries > 0 ? (
        <Button variant="secondary" size="xs" onClick={onLoadMore}>{t('blackboard.loadMoreEntries')}</Button>
      ) : null}
    </section>
  );
}
