/**
 * Purpose: Right Sidebar 'diff' tab displaying uncommitted, branch, and turn Git diffs with unified/split view and inline review comments.
 * Context: Keep-alive panel inside WorkspaceHubPane; feeds pending review comments into diffReviewStore for ComposerDiffCommentStrip.
 * Exports/Usage: Export RightSidebarDiffTab and RightSidebarDiffTabProps from './RightSidebarDiffTab.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/workspaceDiffClient.ts, ./diffReviewStore.ts, ./diffReviewModel.ts, ../file-viewer/index.ts.
 */
import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import {
  AlignJustify,
  ChevronDown,
  ChevronRight,
  Columns2,
  ExternalLink,
  GitBranch,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  fetchWorkspaceDiff,
  type DiffScope,
  type WorkspaceDiffFile,
  type WorkspaceDiffHunk,
  type WorkspaceDiffLine,
  type WorkspaceDiffRepoInfo,
  type WorkspaceDiffResponseData,
} from '../../api/workspaceDiffClient.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { toScopeKey } from '../../types/index.ts';
import { openFileViewer } from '../file-viewer/index.ts';
import { HubSearchInput } from './RightSidebarFilesTab.tsx';
import {
  DIFF_STATUS_BADGE,
  buildSplitDiffRows,
  collectSnippetForRange,
  computeDefaultCollapsedFiles,
  filterDiffFiles,
  formatLineRangeLabel,
  getDiffScopeOptions,
  getLineAttachmentMatches,
  isDiffLineSelected,
  pickLatestTurnMessageId,
  resolveLineSideAndNumber,
  type DiffViewLayout,
  type DraftCommentAnchor,
} from './diffReviewModel.ts';
import {
  addDiffReviewComment,
  removeDiffReviewComment,
  updateDiffReviewComment,
  useDiffReviewComments,
  type DiffReviewComment,
} from './diffReviewStore.ts';
import './diffReview.css';

export interface RightSidebarDiffTabProps {
  readonly active: boolean;
  readonly baseUrl: string;
  readonly cwd: string;
  readonly conversationId: string | null;
}

interface CommentCallbacks {
  readonly onSaveDraft: (text: string) => void;
  readonly onCancelDraft: () => void;
  readonly onUpdateComment: (id: string, text: string) => void;
  readonly onDeleteComment: (id: string) => void;
}

function useWorkspaceDiffQuery(params: {
  enabled: boolean; baseUrl: string; cwd: string; conversationId: string | null;
  repoRoot: string; scope: DiffScope; turnMessageId: string | null;
  ignoreWhitespace: boolean; refreshNonce: number;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<WorkspaceDiffResponseData | null>(null);

  useEffect(() => {
    if (!params.enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchWorkspaceDiff(params.baseUrl, {
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      ...(params.repoRoot ? { repoRoot: params.repoRoot } : {}),
      scope: params.scope,
      ...(params.scope === 'turn' && params.turnMessageId ? { turnMessageId: params.turnMessageId } : {}),
      ignoreWhitespace: params.ignoreWhitespace,
    }, controller.signal)
      .then((res) => { if (!controller.signal.aborted) { setData(res); setLoading(false); } })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : i18n.t('workspace:diff.loadFailed'));
        setLoading(false);
      });
    return () => controller.abort();
  }, [params.enabled, params.baseUrl, params.cwd, params.conversationId, params.repoRoot, params.scope, params.turnMessageId, params.ignoreWhitespace, params.refreshNonce]);

  return { loading, error, data };
}

function DiffToolbar(p: {
  scope: DiffScope; layout: DiffViewLayout; ignoreWhitespace: boolean; loading: boolean;
  repos: readonly WorkspaceDiffRepoInfo[]; selectedRepo: string; query: string;
  onScopeChange: (next: DiffScope) => void; onLayoutChange: (next: DiffViewLayout) => void;
  onToggleWhitespace: () => void; onRepoChange: (repoRoot: string) => void;
  onRefresh: () => void; onQueryChange: (q: string) => void;
}) {
  const { t } = useTranslation('workspace');
  const scopeOptions = getDiffScopeOptions();
  return (
    <div className="mbot-diff-toolbar">
      <div className="mbot-diff-toolbar__row">
        <div className="mbot-diff-segmented" role="group" aria-label={t('diff.scopeGroupAria')}>
          {scopeOptions.map((opt) => (
            <button key={opt.id} type="button" data-testid={`diff-scope-${opt.id}`}
              className={`mbot-diff-segmented__btn${p.scope === opt.id ? ' mbot-diff-segmented__btn--active' : ''}`}
              onClick={() => p.onScopeChange(opt.id)}>{opt.label}</button>
          ))}
        </div>
        <div className="mbot-diff-controls">
          <div className="mbot-diff-segmented" role="group" aria-label={t('diff.layoutGroupAria')}>
            <button type="button" data-testid="diff-layout-unified" title={t('diff.layoutUnifiedTitle')}
              className={`mbot-diff-segmented__btn${p.layout === 'unified' ? ' mbot-diff-segmented__btn--active' : ''}`}
              onClick={() => p.onLayoutChange('unified')}><AlignJustify size={12} aria-hidden="true" /><span>{t('diff.layoutUnifiedShort')}</span></button>
            <button type="button" data-testid="diff-layout-split" title={t('diff.layoutSplitTitle')}
              className={`mbot-diff-segmented__btn${p.layout === 'split' ? ' mbot-diff-segmented__btn--active' : ''}`}
              onClick={() => p.onLayoutChange('split')}><Columns2 size={12} aria-hidden="true" /><span>{t('diff.layoutSplitShort')}</span></button>
          </div>
          <button type="button" data-testid="diff-whitespace-toggle" aria-pressed={p.ignoreWhitespace}
            className={`mbot-diff-toggle-btn${p.ignoreWhitespace ? ' mbot-diff-toggle-btn--active' : ''}`}
            onClick={p.onToggleWhitespace}>{t('diff.ignoreWhitespace')}</button>
          <button type="button" className="mbot-diff-icon-btn" aria-label={t('diff.refreshChanges')} title={t('diff.refreshChanges')}
            data-testid="diff-refresh-btn" onClick={p.onRefresh}>
            {p.loading ? <Loader2 size={13} className="mbot-hub-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
          </button>
        </div>
      </div>
      {p.repos.length > 1 ? (
        <div className="mbot-diff-toolbar__row">
          <select className="mbot-diff-repo-select" aria-label={t('diff.selectRepoAria')} data-testid="diff-repo-select"
            value={p.selectedRepo} onChange={(e) => p.onRepoChange(e.target.value)}>
            {p.repos.map((r) => <option key={r.path} value={r.path}>{r.name}{r.branch ? ` (${r.branch})` : ''}</option>)}
          </select>
        </div>
      ) : null}
      <HubSearchInput query={p.query} placeholder={t('diff.filterPlaceholder')} ariaLabel={t('diff.filterAria')}
        onChange={p.onQueryChange} onClear={() => p.onQueryChange('')} />
    </div>
  );
}

function InlineCommentDraftBox({ draft, onSave, onCancel }: { draft: DraftCommentAnchor; onSave: (text: string) => void; onCancel: () => void }) {
  const { t } = useTranslation(['workspace', 'common']);
  const [text, setText] = useState('');
  const rangeLabel = formatLineRangeLabel(draft.startLine, draft.endLine);
  const sideLabel = draft.side === 'original' ? t('workspace:diff.sideOriginal') : t('workspace:diff.sideModified');
  return (
    <div className="mbot-diff-inline-box" data-testid="diff-inline-comment-box">
      <div className="mbot-diff-inline-box__head">
        <span>{t('workspace:diff.inlineBoxHeader', { path: draft.filePath, range: rangeLabel, side: sideLabel })}</span>
        <span>{t('workspace:diff.shiftClickHint')}</span>
      </div>
      <textarea className="mbot-diff-inline-box__textarea" placeholder={t('workspace:diff.inlinePlaceholder')}
        value={text} onChange={(e) => setText(e.target.value)} autoFocus />
      <div className="mbot-diff-inline-box__actions">
        <button type="button" className="mbot-diff-btn" onClick={onCancel}>{t('common:cancel')}</button>
        <button type="button" className="mbot-diff-btn mbot-diff-btn--primary" disabled={!text.trim()} onClick={() => onSave(text)}>{t('workspace:diff.addComment')}</button>
      </div>
    </div>
  );
}

function SavedCommentBadge({ item, onUpdate, onDelete }: { item: DiffReviewComment; onUpdate: (id: string, nextText: string) => void; onDelete: (id: string) => void }) {
  const { t } = useTranslation(['workspace', 'common']);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState(item.comment);
  const rangeLabel = formatLineRangeLabel(item.startLine, item.endLine);
  const sideLabel = item.side === 'original' ? t('workspace:diff.sideOriginal') : t('workspace:diff.sideModified');
  return (
    <div className="mbot-diff-comment-badge" data-testid={`diff-saved-comment-${item.id}`}>
      <div className="mbot-diff-comment-badge__top">
        <span>{rangeLabel} · {sideLabel}</span>
        <div className="mbot-diff-comment-badge__btns">
          <button type="button" className="mbot-diff-icon-btn" aria-label={t('workspace:diff.editCommentAria')}
            onClick={() => { setDraftText(item.comment); setEditing((v) => !v); }}><Pencil size={11} aria-hidden="true" /></button>
          <button type="button" className="mbot-diff-icon-btn" aria-label={t('workspace:diff.deleteCommentAria')}
            onClick={() => onDelete(item.id)}><Trash2 size={11} aria-hidden="true" /></button>
        </div>
      </div>
      {editing ? (
        <>
          <textarea className="mbot-diff-inline-box__textarea" value={draftText} onChange={(e) => setDraftText(e.target.value)} />
          <div className="mbot-diff-inline-box__actions">
            <button type="button" className="mbot-diff-btn" onClick={() => setEditing(false)}>{t('common:cancel')}</button>
            <button type="button" className="mbot-diff-btn mbot-diff-btn--primary" disabled={!draftText.trim()}
              onClick={() => { onUpdate(item.id, draftText); setEditing(false); }}>{t('common:save')}</button>
          </div>
        </>
      ) : (
        <div className="mbot-diff-comment-badge__text">{item.comment}</div>
      )}
    </div>
  );
}

function LineAttachments({ line, hunkHeader, filePath, draft, comments, callbacks }: {
  line: WorkspaceDiffLine | null; hunkHeader: string; filePath: string;
  draft: DraftCommentAnchor | null; comments: readonly DiffReviewComment[]; callbacks: CommentCallbacks;
}) {
  const { showDraft, matchedComments } = getLineAttachmentMatches(line, hunkHeader, filePath, draft, comments);
  if (!showDraft && matchedComments.length === 0) return null;
  return (
    <>
      {matchedComments.map((c) => <SavedCommentBadge key={c.id} item={c} onUpdate={callbacks.onUpdateComment} onDelete={callbacks.onDeleteComment} />)}
      {showDraft && draft ? <InlineCommentDraftBox draft={draft} onSave={callbacks.onSaveDraft} onCancel={callbacks.onCancelDraft} /> : null}
    </>
  );
}

function DiffUnifiedHunk({ filePath, hunk, draft, comments, onPickLine, callbacks }: {
  filePath: string; hunk: WorkspaceDiffHunk; draft: DraftCommentAnchor | null;
  comments: readonly DiffReviewComment[]; onPickLine: (hunk: WorkspaceDiffHunk, line: WorkspaceDiffLine, shiftKey: boolean) => void;
  callbacks: CommentCallbacks;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div>
      <div className="mbot-diff-hunk__header">{hunk.header}</div>
      <div className="mbot-diff-table">
        {hunk.lines.map((line, idx) => {
          const lineCls = line.kind === 'add' ? ' mbot-diff-line--add' : line.kind === 'del' ? ' mbot-diff-line--del' : '';
          const selCls = isDiffLineSelected(line, filePath, draft) ? ' mbot-diff-line--selected' : '';
          return (
            <div key={`${hunk.header}-${idx}`}>
              <div className={`mbot-diff-row${lineCls}${selCls}`}>
                <button type="button" className="mbot-diff-gutter-btn" aria-label={t('diff.addLineCommentAria')}
                  onClick={(e: MouseEvent<HTMLButtonElement>) => onPickLine(hunk, line, e.shiftKey)}>
                  <Plus size={11} aria-hidden="true" />
                </button>
                <span className="mbot-diff-ln">{line.oldLine ?? ''}</span>
                <span className="mbot-diff-ln">{line.newLine ?? ''}</span>
                <span className="mbot-diff-code">{line.text || ' '}</span>
              </div>
              <LineAttachments line={line} hunkHeader={hunk.header} filePath={filePath} draft={draft} comments={comments} callbacks={callbacks} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SplitCell({ filePath, line, sideType, draft, onPick }: {
  filePath: string; line: WorkspaceDiffLine | null; sideType: 'left' | 'right';
  draft: DraftCommentAnchor | null; onPick: (line: WorkspaceDiffLine, shiftKey: boolean) => void;
}) {
  const { t } = useTranslation('workspace');
  if (!line) return <div className="mbot-diff-split-cell"><span /><span className="mbot-diff-ln" /><span className="mbot-diff-code" /></div>;
  const lineCls = line.kind === 'add' ? ' mbot-diff-line--add' : line.kind === 'del' ? ' mbot-diff-line--del' : '';
  const selCls = isDiffLineSelected(line, filePath, draft) ? ' mbot-diff-line--selected' : '';
  const num = sideType === 'left' ? line.oldLine : line.newLine;
  return (
    <div className={`mbot-diff-split-cell${lineCls}${selCls}`}>
      <button type="button" className="mbot-diff-gutter-btn" aria-label={t('diff.addLineCommentAria')}
        onClick={(e: MouseEvent<HTMLButtonElement>) => onPick(line, e.shiftKey)}>
        <Plus size={11} aria-hidden="true" />
      </button>
      <span className="mbot-diff-ln">{num ?? ''}</span>
      <span className="mbot-diff-code">{line.text || ' '}</span>
    </div>
  );
}

function DiffSplitHunk({ filePath, hunk, draft, comments, onPickLine, callbacks }: {
  filePath: string; hunk: WorkspaceDiffHunk; draft: DraftCommentAnchor | null;
  comments: readonly DiffReviewComment[]; onPickLine: (hunk: WorkspaceDiffHunk, line: WorkspaceDiffLine, shiftKey: boolean) => void;
  callbacks: CommentCallbacks;
}) {
  const splitRows = useMemo(() => buildSplitDiffRows(hunk.lines), [hunk.lines]);
  return (
    <div>
      <div className="mbot-diff-hunk__header">{hunk.header}</div>
      <div className="mbot-diff-table">
        {splitRows.map((row) => (
          <div key={row.key}>
            <div className="mbot-diff-row--split">
              <SplitCell filePath={filePath} line={row.left} sideType="left" draft={draft} onPick={(l, s) => onPickLine(hunk, l, s)} />
              <SplitCell filePath={filePath} line={row.right} sideType="right" draft={draft} onPick={(l, s) => onPickLine(hunk, l, s)} />
            </div>
            {row.left && row.left !== row.right ? (
              <LineAttachments line={row.left} hunkHeader={hunk.header} filePath={filePath} draft={draft} comments={comments} callbacks={callbacks} />
            ) : null}
            {row.right ? (
              <LineAttachments line={row.right} hunkHeader={hunk.header} filePath={filePath} draft={draft} comments={comments} callbacks={callbacks} />
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function DiffFileSection(p: {
  file: WorkspaceDiffFile; collapsed: boolean; layout: DiffViewLayout; effectiveCwd: string;
  conversationId: string | null; draft: DraftCommentAnchor | null; comments: readonly DiffReviewComment[];
  onToggleCollapse: () => void; onPickLine: (filePath: string, hunk: WorkspaceDiffHunk, line: WorkspaceDiffLine, shiftKey: boolean) => void;
  callbacks: CommentCallbacks;
}) {
  const { t } = useTranslation('workspace');
  const { file, collapsed, layout } = p;
  const displayPath = file.oldPath && file.status === 'renamed' ? `${file.oldPath} → ${file.path}` : file.path;
  const firstLine = file.status === 'deleted' ? 1 : (file.hunks[0]?.newStart || 1);
  return (
    <section className="mbot-diff-file" data-testid={`diff-file-${file.path}`}>
      <header className="mbot-diff-file__header">
        <button type="button" className="mbot-diff-file__toggle" onClick={p.onToggleCollapse} aria-expanded={!collapsed}>
          {collapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          <span className={`mbot-diff-file__status mbot-diff-file__status--${file.status}`}>{DIFF_STATUS_BADGE[file.status]}</span>
          <span className="mbot-diff-file__path" title={displayPath}>{displayPath}</span>
        </button>
        <div className="mbot-diff-file__actions">
          <span className="mbot-diff-stat--add">+{file.additions}</span>
          <span className="mbot-diff-stat--del">-{file.deletions}</span>
          <button type="button" className="mbot-diff-open-btn" data-testid={`diff-open-file-${file.path}`}
            onClick={() => openFileViewer({ filePath: file.path, initialLine: firstLine, ...(p.effectiveCwd ? { cwd: p.effectiveCwd } : {}), ...(p.conversationId ? { conversationId: p.conversationId } : {}) })}>
            <ExternalLink size={11} aria-hidden="true" /><span>{t('diff.openFullFile')}</span>
          </button>
        </div>
      </header>
      {!collapsed ? (
        <>
          {file.binary ? <div className="mbot-diff-file__notice">{t('diff.binaryNotice')}</div> : null}
          {file.truncated ? <div className="mbot-diff-file__notice">{t('diff.truncatedNotice')}</div> : null}
          {!file.binary && file.hunks.map((hunk) =>
            layout === 'split'
              ? <DiffSplitHunk key={hunk.header} filePath={file.path} hunk={hunk} draft={p.draft} comments={p.comments} onPickLine={(h, l, s) => p.onPickLine(file.path, h, l, s)} callbacks={p.callbacks} />
              : <DiffUnifiedHunk key={hunk.header} filePath={file.path} hunk={hunk} draft={p.draft} comments={p.comments} onPickLine={(h, l, s) => p.onPickLine(file.path, h, l, s)} callbacks={p.callbacks} />)}
        </>
      ) : null}
    </section>
  );
}

function DiffMetaBar({ data }: { data: WorkspaceDiffResponseData | null }) {
  const { t } = useTranslation('workspace');
  if (!data?.isGitRepo) return null;
  return (
    <div className="mbot-diff-toolbar" style={{ paddingTop: 6, paddingBottom: 6 }}>
      <div className="mbot-diff-meta-bar">
        <span className="mbot-diff-meta-bar__branch">
          <GitBranch size={12} aria-hidden="true" />
          <span>{data.branch ?? 'HEAD'}{data.baseRef ? ` ← ${data.baseRef}` : ''}</span>
        </span>
        <span className="mbot-diff-meta-bar__stats">
          <span>{t('diff.filesChangedCount', { count: data.stats.filesChanged })}</span>
          <span className="mbot-diff-stat--add">+{data.stats.additions}</span>
          <span className="mbot-diff-stat--del">-{data.stats.deletions}</span>
        </span>
      </div>
    </div>
  );
}

function DiffEmptyStatus({ error, data, query, fileCount }: {
  error: string | null; data: WorkspaceDiffResponseData | null; query: string; fileCount: number;
}) {
  const { t } = useTranslation('workspace');
  if (error) return <div className="mbot-hub-error">{error}</div>;
  if (data && !data.isGitRepo) return <div className="mbot-hub-empty">{t('diff.notGitRepo')}</div>;
  if (data?.isGitRepo && fileCount === 0) {
    return <div className="mbot-hub-empty">{query.trim() ? t('diff.emptyFiltered') : t('diff.emptyNoChanges')}</div>;
  }
  return null;
}

function toggleFileCollapse(prev: Set<string>, filePath: string): Set<string> {
  const next = new Set(prev);
  if (next.has(filePath)) next.delete(filePath);
  else next.add(filePath);
  return next;
}

function buildCommentCallbacks(
  conversationId: string | null,
  draft: DraftCommentAnchor | null,
  setDraft: (next: DraftCommentAnchor | null) => void,
): CommentCallbacks {
  return {
    onSaveDraft: (text) => {
      if (!draft || !conversationId) return;
      addDiffReviewComment({
        conversationId, filePath: draft.filePath, startLine: draft.startLine,
        endLine: draft.endLine, side: draft.side, codeSnippet: draft.codeSnippet, comment: text,
      });
      setDraft(null);
    },
    onCancelDraft: () => setDraft(null),
    onUpdateComment: (id, text) => { if (conversationId) updateDiffReviewComment(conversationId, id, text); },
    onDeleteComment: (id) => { if (conversationId) removeDiffReviewComment(conversationId, id); },
  };
}

function computeNextDraftAnchor(
  prev: DraftCommentAnchor | null, filePath: string, hunk: WorkspaceDiffHunk, line: WorkspaceDiffLine, shiftKey: boolean,
): DraftCommentAnchor | null {
  const info = resolveLineSideAndNumber(line);
  if (!info) return null;
  const isRange = shiftKey && prev && prev.filePath === filePath && prev.side === info.side;
  const startLine = isRange ? Math.min(prev.startLine, info.lineNumber) : info.lineNumber;
  const endLine = isRange ? Math.max(prev.startLine, info.lineNumber) : info.lineNumber;
  return {
    filePath, hunkHeader: hunk.header, side: info.side, startLine, endLine,
    codeSnippet: collectSnippetForRange(hunk.lines, info.side, startLine, endLine),
  };
}

function useDiffTabControls(conversationId: string | null) {
  const [scope, setScope] = useState<DiffScope>('uncommitted');
  const [layout, setLayout] = useState<DiffViewLayout>('unified');
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [selectedRepo, setSelectedRepo] = useState('');
  const [query, setQuery] = useState('');
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());
  const [draft, setDraft] = useState<DraftCommentAnchor | null>(null);

  useEffect(() => {
    setSelectedRepo('');
    setDraft(null);
  }, [conversationId]);

  return {
    scope, setScope, layout, setLayout, ignoreWhitespace, setIgnoreWhitespace,
    selectedRepo, setSelectedRepo, query, setQuery, refreshNonce, setRefreshNonce,
    collapsedFiles, setCollapsedFiles, draft, setDraft,
  };
}

export function RightSidebarDiffTab({ active, baseUrl, cwd, conversationId }: RightSidebarDiffTabProps) {
  const ctrl = useDiffTabControls(conversationId);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const scopeKey = conversationId ? toScopeKey(conversationId, activeThreadId) : '';
  const messages = useDaemonStore((s) => (scopeKey ? s.messagesByScope[scopeKey] : undefined));
  const latestTurnMessageId = useMemo(() => pickLatestTurnMessageId(messages), [messages]);
  const comments = useDiffReviewComments(conversationId);
  const { loading, error, data } = useWorkspaceDiffQuery({
    enabled: active, baseUrl, cwd, conversationId, repoRoot: ctrl.selectedRepo,
    scope: ctrl.scope, turnMessageId: latestTurnMessageId, ignoreWhitespace: ctrl.ignoreWhitespace, refreshNonce: ctrl.refreshNonce,
  });

  useEffect(() => { if (data?.files) ctrl.setCollapsedFiles(computeDefaultCollapsedFiles(data.files)); }, [data]);
  const filteredFiles = useMemo(() => filterDiffFiles(data?.files ?? [], ctrl.query), [data?.files, ctrl.query]);
  const effectiveCwd = data?.repoRoot || cwd;
  const callbacks = buildCommentCallbacks(conversationId, ctrl.draft, ctrl.setDraft);

  return (
    <div className="mbot-rs-tabpanel mbot-diff-panel" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-diff">
      <DiffToolbar scope={ctrl.scope} layout={ctrl.layout} ignoreWhitespace={ctrl.ignoreWhitespace} loading={loading}
        repos={data?.repos ?? []} selectedRepo={data?.repoRoot ?? ctrl.selectedRepo} query={ctrl.query}
        onScopeChange={ctrl.setScope} onLayoutChange={ctrl.setLayout} onToggleWhitespace={() => ctrl.setIgnoreWhitespace((v) => !v)}
        onRepoChange={ctrl.setSelectedRepo} onRefresh={() => ctrl.setRefreshNonce((n) => n + 1)} onQueryChange={ctrl.setQuery} />
      <DiffMetaBar data={data} />
      <div className="mbot-diff-scroll">
        <DiffEmptyStatus error={error} data={data} query={ctrl.query} fileCount={filteredFiles.length} />
        {filteredFiles.map((file) => (
          <DiffFileSection key={file.path} file={file} collapsed={ctrl.collapsedFiles.has(file.path)} layout={ctrl.layout}
            effectiveCwd={effectiveCwd} conversationId={conversationId} draft={ctrl.draft} comments={comments}
            onToggleCollapse={() => ctrl.setCollapsedFiles((prev) => toggleFileCollapse(prev, file.path))}
            onPickLine={(fp, h, l, s) => ctrl.setDraft((prev) => computeNextDraftAnchor(prev, fp, h, l, s))} callbacks={callbacks} />
        ))}
      </div>
    </div>
  );
}
