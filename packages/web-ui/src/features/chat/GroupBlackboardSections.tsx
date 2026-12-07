/**
 * Purpose: Modular subcomponents for GroupBlackboardDrawer (DigestCard, EntryStreamRow, Digests/Entries sections).
 * Context: Keeps GroupBlackboardDrawer.tsx concise and every function <= 50 lines.
 * Exports/Usage: Export BlackboardTopBar, BlackboardDigestsSection, and BlackboardEntriesSection.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts.
 */
import { useState, type FormEvent } from 'react';
import { Archive, Ban, ChevronDown, ChevronRight, Layers, Pencil, Plus, Sparkles } from 'lucide-react';
import { Badge, Button, Input, Textarea } from '../../components/ui/index.ts';
import type {
  BlackboardDigestRecord,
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
  const [draftContent, setDraftContent] = useState(initialContent);
  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!draftContent.trim()) return;
    await onSave(draftContent.trim());
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="mbot-bb-section">
      <Textarea rows={2} value={draftContent} onChange={(e) => setDraftContent(e.target.value)} aria-label={`编辑 ${keyId}`} />
      <div className="mbot-bb-digest-card__actions">
        <Button type="submit" variant="cta" size="xs" loading={busy}>确认覆盖 (Supersede)</Button>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>取消</Button>
      </div>
    </form>
  );
}

function DigestCardHeader({ digest, isRevoked }: { digest: BlackboardDigestRecord; isRevoked: boolean }) {
  const scopeTone = digest.scopeType === 'global' ? 'info' : digest.scopeType === 'workspace' ? 'accent' : 'neutral';
  const scopeLabel = digest.scopeType === 'global' ? 'Global' : digest.scopeType === 'workspace' ? '工作区' : 'Group';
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
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => setEditing(true)}><Pencil size={11} /><span>编辑 / Supersede</span></Button>
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => void onRevoke(digest)}><Ban size={11} /><span>撤销 (Revoke)</span></Button>
            </div>
          ) : null}
        </>
      )}
    </article>
  );
}

function EntryStreamRow({ entry }: { entry: BlackboardEntryRecord }) {
  const [expanded, setExpanded] = useState(false);
  const hasFiles = Boolean(entry.files && entry.files.length > 0);
  const hasRaw = entry.raw !== undefined && entry.raw !== null;

  return (
    <article className="mbot-bb-entry">
      <div className="mbot-bb-entry__head">
        <span className="mbot-bb-entry__seq">
          E-{entry.seq}{entry.partnerId ? ` · @${entry.partnerId}` : ''}
        </span>
        <div className="mbot-bb-digest-card__badges">
          {entry.archived ? <Badge tone="outline" size="xs">已归档</Badge> : null}
          <span>{new Date(entry.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
      </div>
      <div className="mbot-bb-entry__summary">{entry.summary}</div>
      {hasFiles || hasRaw ? (
        <div className="mbot-bb-entry__details">
          <button
            type="button"
            className="mbot-header-icon-btn"
            style={{ width: 'auto', height: 'auto', padding: '2px 4px', fontSize: 11, gap: 4 }}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>{hasFiles ? `files (${entry.files!.length})` : 'raw details'}</span>
          </button>
          {expanded ? (
            <div>
              {hasFiles ? <div className="mbot-bb-entry__pre">{entry.files!.join('\n')}</div> : null}
              {hasRaw ? <pre className="mbot-bb-entry__pre">{JSON.stringify(entry.raw, null, 2)}</pre> : null}
            </div>
          ) : null}
        </div>
      ) : null}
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
  return (
    <div className="mbot-bb-topbar">
      <div className="mbot-bb-watermark">
        <Badge tone="info" size="sm">E-WaterMark {watermark.activeEntries}/{watermark.highWatermark}</Badge>
        <Badge tone="outline" size="sm">Epoch {watermark.leaseEpoch}</Badge>
      </div>
      <Button variant="cta" size="sm" loading={compacting} onClick={onCompact}>
        <Sparkles size={13} />
        <span>立即沉淀归档 (Compact & Learn)</span>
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
        <select className="mbot-bb-select" aria-label="作用域" value={scopeType} onChange={(e) => setScopeType(e.target.value as BlackboardScopeType)}>
          <option value="group">Group (S/U)</option>
          <option value="workspace">工作区 (W)</option>
          <option value="global">Global (G)</option>
        </select>
        <Input size="sm" placeholder="Key ID (如 S-api-freeze, W-repo-law, U-pref, G-style)" aria-label="摘要 Key ID" value={keyId} onChange={(e) => setKeyId(e.target.value)} />
      </div>
      <Textarea rows={2} placeholder="输入事实、约束或决策内容…" aria-label="摘要内容" value={content} onChange={(e) => setContent(e.target.value)} />
      <div className="mbot-bb-digest-card__actions">
        <Button type="submit" variant="cta" size="xs" loading={busy}>保存卡片</Button>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>取消</Button>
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
  const [adding, setAdding] = useState(false);

  return (
    <section className="mbot-bb-section" aria-label="关键决策摘要卡片">
      <div className="mbot-bb-section__head">
        <span className="mbot-bb-section__title">
          <Layers size={13} style={{ marginRight: 5, verticalAlign: '-2px' }} />
          G-* / W-* / S-* / U-* 摘要卡片 ({digests.length})
        </span>
        <Button variant="secondary" size="xs" onClick={() => setAdding((v) => !v)}>
          <Plus size={12} /><span>新增卡片</span>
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
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>暂无共享摘要卡片。</div>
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
  return (
    <section className="mbot-bb-section" aria-label="蒸馏事件流">
      <div className="mbot-bb-section__head">
        <span className="mbot-bb-section__title">E-&lt;seq&gt; 蒸馏事件流 ({visibleEntries.length})</span>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--text-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={includeArchived} onChange={(e) => onToggleArchived(e.target.checked)} />
          <Archive size={11} /><span>包含已归档</span>
        </label>
      </div>
      <div className="mbot-bb-entries-list">
        {loading && visibleEntries.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>正在加载黑板事件流…</div>
        ) : visibleEntries.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>暂无蒸馏事件记录。</div>
        ) : (
          visibleEntries.map((entry) => <EntryStreamRow key={entry.seq} entry={entry} />)
        )}
      </div>
      {hasMore && totalEntries > 0 ? (
        <Button variant="secondary" size="xs" onClick={onLoadMore}>加载更早事件 (分页)</Button>
      ) : null}
    </section>
  );
}
