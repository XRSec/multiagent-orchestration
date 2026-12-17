/**
 * Purpose: Cindy-style Cmd+K / Ctrl+K Command Palette & Quick Switcher with FTS5 search and Paseo Archived tab (#13053).
 * Context: Unifies local conversations, partners, external imports, quick actions, remote FTS5 hits, and archived restoration.
 * Exports/Usage: Export CommandPaletteDialog and CommandPaletteDialogProps for App.tsx.
 * Prerequisites: React 19, lucide-react, ../../api/searchClient.ts, ../../store/daemonStore.ts, ./commandPaletteArchived.tsx.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, Loader2, Search, X } from 'lucide-react';
import '../../i18n/index.ts';
import { hasNonEmptySearchQuery, searchDaemon, type SearchHit } from '../../api/searchClient.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { summarizeAttentionInbox } from '../attention/index.ts';
import {
  buildCommandPaletteEntries,
  filterCommandPaletteEntries,
} from './sidebarShortcutsModel.ts';
import {
  CommandPaletteArchivedList,
  filterArchivedConversations,
  restoreArchivedConversation,
} from './commandPaletteArchived.tsx';
import {
  CommandPaletteRow,
  EXTENDED_SECTION_LABELS,
  buildAttentionPaletteEntry,
  executePaletteEntry,
  importAndOpenCandidate,
  mergePaletteWithSearchHits,
  stripPaletteSearchPrefix,
  toPaletteImportCandidates,
  type ExtendedPaletteEntry,
} from './commandPaletteHelpers.tsx';

export interface CommandPaletteDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

type PaletteTabMode = 'all' | 'archived';

const TAB_BAR_STYLE = { display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 14px', borderBottom: '1px solid var(--border-subtle)' } as const;

function tabButtonStyle(active: boolean) {
  return {
    display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '4px 10px',
    border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-full)',
    backgroundColor: active ? 'var(--accent-cta-bg)' : 'var(--bg-chip)',
    color: active ? 'var(--accent-cta-fg)' : 'var(--text-secondary)', fontSize: '12px', fontWeight: 500, cursor: 'pointer',
  } as const;
}

function CommandPaletteTabBar({ tab, archivedCount, onTabChange }: { tab: PaletteTabMode; archivedCount: number; onTabChange: (next: PaletteTabMode) => void }) {
  const { t } = useTranslation('sidebar');
  return (
    <div style={TAB_BAR_STYLE} role="tablist" aria-label={t('cmdk.tablistAria')}>
      <button type="button" role="tab" aria-selected={tab === 'all'} data-testid="cmdk-tab-all" style={tabButtonStyle(tab === 'all')} onClick={() => onTabChange('all')}>
        <span>{t('cmdk.tabAll')}</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === 'archived'} data-testid="cmdk-tab-archived" style={tabButtonStyle(tab === 'archived')} onClick={() => onTabChange('archived')}>
        <Archive size={12} aria-hidden="true" />
        <span>{t('cmdk.tabArchived')}{archivedCount > 0 ? ` (${archivedCount})` : ''}</span>
      </button>
    </div>
  );
}

function CommandPaletteSearchHeader({
  inputRef, query, tab, archivedCount, isSearching, onChange, onClear, onTabChange,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>; query: string; tab: PaletteTabMode; archivedCount: number;
  isSearching: boolean; onChange: (value: string) => void; onClear: () => void; onTabChange: (next: PaletteTabMode) => void;
}) {
  const { t } = useTranslation('sidebar');
  const placeholder = t(tab === 'archived' ? 'cmdk.searchPlaceholderArchived' : 'cmdk.searchPlaceholderAll');
  return (
    <>
      <div className="mbot-cmdk-search">
        {isSearching ? <Loader2 size={16} className="mbot-cmdk-search__icon" aria-hidden="true" /> : <Search size={16} className="mbot-cmdk-search__icon" aria-hidden="true" />}
        <input ref={inputRef} type="text" className="mbot-cmdk-search__input" value={query} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={t('cmdk.searchInputAria')} />
        {query ? <button type="button" className="mbot-cmdk-search__clear" aria-label={t('cmdk.clearSearchAria')} onClick={onClear}><X size={12} aria-hidden="true" /></button> : null}
      </div>
      <CommandPaletteTabBar tab={tab} archivedCount={archivedCount} onTabChange={onTabChange} />
    </>
  );
}

function CommandPaletteList({
  listRef,
  items,
  activeIndex,
  importingId,
  onHover,
  onSelect,
}: {
  listRef: React.RefObject<HTMLDivElement | null>;
  items: readonly ExtendedPaletteEntry[];
  activeIndex: number;
  importingId: string | null;
  onHover: (index: number) => void;
  onSelect: (entry: ExtendedPaletteEntry, jumpToHub?: boolean) => void;
}) {
  const { t } = useTranslation('sidebar');
  if (items.length === 0) {
    return (
      <div ref={listRef} className="mbot-cmdk-list" role="listbox">
        <div className="mbot-cmdk-empty">{t('cmdk.emptyAll')}</div>
      </div>
    );
  }
  return (
    <div ref={listRef} className="mbot-cmdk-list" role="listbox">
      {items.map((item, index) => {
        const showSection = item.section !== items[index - 1]?.section;
        return (
          <div key={item.id}>
            {showSection ? (
              <div className={index > 0 ? 'mbot-cmdk-section mbot-cmdk-section--bordered' : 'mbot-cmdk-section'}>
                {t(`cmdk.sections.${item.section}`)}
              </div>
            ) : null}
            <CommandPaletteRow
              entry={item}
              index={index}
              isActive={index === activeIndex}
              isImporting={importingId === item.id}
              disabled={importingId !== null}
              onHover={() => onHover(index)}
              onSelect={() => onSelect(item)}
              onJumpPartnerHub={item.partnerId ? () => onSelect(item, true) : undefined}
            />
          </div>
        );
      })}
    </div>
  );
}

function CommandPaletteFooter({ tab }: { tab: PaletteTabMode }) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-cmdk-footer">
      <span className="mbot-cmdk-footer__keys">
        <span className="mbot-cmdk-footer__hint">
          <kbd className="mbot-cmdk-kbd">↑↓</kbd> {t('cmdk.footerNav')}
        </span>
        <span className="mbot-cmdk-footer__hint">
          <kbd className="mbot-cmdk-kbd">↵</kbd> {t(tab === 'archived' ? 'cmdk.footerViewRestore' : 'cmdk.footerExecuteJump')}
        </span>
        <span className="mbot-cmdk-footer__hint">
          <kbd className="mbot-cmdk-kbd">Esc</kbd> {t('cmdk.footerClose')}
        </span>
      </span>
      <span>{t('cmdk.footerLegend')}</span>
    </div>
  );
}

function usePaletteKeyboard(
  itemCount: number,
  activeIndex: number,
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>,
  onActivate: (index: number, shiftKey: boolean) => void,
  onClose: () => void,
): (event: React.KeyboardEvent<HTMLDivElement>) => void {
  return (event) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const isNext = event.key === 'ArrowDown' || (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'n');
    const isPrev = event.key === 'ArrowUp' || (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'p');
    if (isNext && itemCount > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % itemCount);
    } else if (isPrev && itemCount > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + itemCount) % itemCount);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      onActivate(activeIndex, event.shiftKey);
    }
  };
}

function usePaletteScanAndFocus(
  inputRef: React.RefObject<HTMLInputElement | null>,
  listRef: React.RefObject<HTMLDivElement | null>,
  executedRef: React.RefObject<boolean>,
  priorFocusRef: React.RefObject<HTMLElement | null>,
  importScan: unknown,
  query: string,
  tab: PaletteTabMode,
  activeIndex: number,
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>,
): void {
  const scanRequestedRef = useRef(false);
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      if (!executedRef.current && priorFocusRef.current?.isConnected) priorFocusRef.current.focus();
    };
  }, [executedRef, inputRef, priorFocusRef]);
  useEffect(() => {
    if (scanRequestedRef.current || importScan !== null) return;
    scanRequestedRef.current = true;
    void daemonStore.scanImports().catch(() => undefined);
  }, [importScan]);
  useEffect(() => setActiveIndex(0), [query, tab, setActiveIndex]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-cmdk-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, listRef]);
}

function useRemotePaletteSearch(tab: PaletteTabMode, query: string) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const [remoteHits, setRemoteHits] = useState<readonly SearchHit[]>([]);
  const [isSearching, setIsSearching] = useState(false);

  useEffect(() => {
    const parsed = stripPaletteSearchPrefix(query);
    const shouldSkip = tab !== 'all' || parsed.mode === 'actions' || parsed.mode === 'partners' || !hasNonEmptySearchQuery(parsed.query);
    if (shouldSkip) {
      setRemoteHits([]);
      setIsSearching(false);
      return;
    }
    const controller = new AbortController();
    setIsSearching(true);
    const timer = window.setTimeout(() => {
      const scope = parsed.mode === 'conversations' ? 'conversations' : 'all';
      void searchDaemon({ baseUrl: daemonBaseUrl || undefined, query: parsed.query, scope, limit: 15, includeArchived: false, signal: controller.signal })
        .then((res) => { if (!controller.signal.aborted) setRemoteHits(res.hits); })
        .catch(() => { if (!controller.signal.aborted) setRemoteHits([]); })
        .finally(() => { if (!controller.signal.aborted) setIsSearching(false); });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [daemonBaseUrl, query, tab]);

  return { remoteHits, isSearching };
}

function useCommandPaletteEntries(importScan: unknown) {
  const { t } = useTranslation('sidebar');
  const conversations = useDaemonStore((s) => s.conversations);
  const partners = useDaemonStore((s) => s.partners);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const permissionsByConv = useDaemonStore((s) => s.permissionsByConv);
  const handoffsByConv = useDaemonStore((s) => s.handoffsByConv);
  const activeTurnsByScope = useDaemonStore((s) => s.activeTurnsByScope);
  const messagesByScope = useDaemonStore((s) => s.messagesByScope);
  const lastReadSeqByConv = useDaemonStore((s) => s.lastReadSeqByConv);

  const importCandidates = useMemo(
    () => toPaletteImportCandidates(importScan as Parameters<typeof toPaletteImportCandidates>[0]),
    [importScan],
  );
  const attentionSummary = useMemo(
    () => summarizeAttentionInbox({ conversations, partners, activeConversationId, permissionsByConv, handoffsByConv, activeTurnsByScope, messagesByScope, lastReadSeqByConv }),
    [conversations, partners, activeConversationId, permissionsByConv, handoffsByConv, activeTurnsByScope, messagesByScope, lastReadSeqByConv],
  );
  const allEntries = useMemo(
    () => [...buildCommandPaletteEntries({ conversations, partners, activeConversationId, importCandidates }), buildAttentionPaletteEntry(attentionSummary)],
    [conversations, partners, activeConversationId, importCandidates, attentionSummary, t],
  );
  return { conversations, partners, activeConversationId, defaultCwd, allEntries };
}

function usePaletteRunHandlers(
  onClose: () => void,
  executedRef: React.RefObject<boolean>,
  importingRef: React.RefObject<boolean>,
  setImportingId: React.Dispatch<React.SetStateAction<string | null>>,
  archivedBusyId: string | null,
  setArchivedBusyId: React.Dispatch<React.SetStateAction<string | null>>,
  meta: { activeConversationId: string | null; conversations: ReturnType<typeof useCommandPaletteEntries>['conversations']; partners: ReturnType<typeof useCommandPaletteEntries>['partners']; defaultCwd: string },
) {
  const runEntry = useCallback((entry: ExtendedPaletteEntry | undefined, jumpToHub = false) => {
    if (!entry || importingRef.current) return;
    if (entry.importCandidate) {
      importingRef.current = true;
      setImportingId(entry.id);
      void importAndOpenCandidate(entry.importCandidate)
        .then((ok) => { if (ok) { executedRef.current = true; onClose(); } })
        .finally(() => { importingRef.current = false; setImportingId(null); });
      return;
    }
    executedRef.current = true;
    onClose();
    requestAnimationFrame(() => { void executePaletteEntry(entry, { ...meta, jumpToHub }); });
  }, [executedRef, importingRef, meta, onClose, setImportingId]);

  const viewArchived = useCallback((conversationId: string) => {
    executedRef.current = true;
    onClose();
    requestAnimationFrame(() => { daemonStore.setActiveNav('chat'); void daemonStore.selectConversation(conversationId); });
  }, [executedRef, onClose]);

  const restoreArchived = useCallback((conversationId: string) => {
    if (archivedBusyId) return;
    setArchivedBusyId(conversationId);
    void restoreArchivedConversation(conversationId, false).finally(() => setArchivedBusyId(null));
  }, [archivedBusyId, setArchivedBusyId]);

  return { runEntry, viewArchived, restoreArchived };
}

function useCommandPaletteController(onClose: () => void) {
  const importScan = useDaemonStore((s) => s.importScan);
  const { conversations, partners, activeConversationId, defaultCwd, allEntries } = useCommandPaletteEntries(importScan);
  const [tab, setTab] = useState<PaletteTabMode>('all');
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [archivedBusyId, setArchivedBusyId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const priorFocusRef = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const executedRef = useRef(false);
  const importingRef = useRef(false);

  const { remoteHits, isSearching } = useRemotePaletteSearch(tab, query);
  const localItems = useMemo(() => filterCommandPaletteEntries(allEntries, query), [allEntries, query]);
  const items = useMemo(() => mergePaletteWithSearchHits(localItems, remoteHits, query), [localItems, remoteHits, query]);
  const allArchived = useMemo(() => filterArchivedConversations(conversations, '', partners), [conversations, partners]);
  const archivedItems = useMemo(() => filterArchivedConversations(conversations, query, partners), [conversations, query, partners]);

  usePaletteScanAndFocus(inputRef, listRef, executedRef, priorFocusRef, importScan, query, tab, activeIndex, setActiveIndex);
  const { runEntry, viewArchived, restoreArchived } = usePaletteRunHandlers(
    onClose, executedRef, importingRef, setImportingId, archivedBusyId, setArchivedBusyId,
    { activeConversationId, conversations, partners, defaultCwd },
  );

  const activeCount = tab === 'archived' ? archivedItems.length : items.length;
  const handleKeyDown = usePaletteKeyboard(activeCount, activeIndex, setActiveIndex, (idx, shiftKey) => {
    if (tab === 'archived') {
      const target = archivedItems[idx];
      if (target) { if (shiftKey) restoreArchived(target.id); else viewArchived(target.id); }
      return;
    }
    runEntry(items[idx], shiftKey);
  }, () => { if (!importingRef.current) onClose(); });

  return {
    tab, setTab, query, setQuery, activeIndex, setActiveIndex, importingId, archivedBusyId,
    isSearching, inputRef, listRef, items, archivedItems, archivedCount: allArchived.length,
    partners, runEntry, viewArchived, restoreArchived, handleKeyDown,
  };
}

function CommandPaletteContent({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('sidebar');
  const ctrl = useCommandPaletteController(onClose);
  return (
    <div
      className="mbot-modal-scrim mbot-cmdk-scrim"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && ctrl.importingId === null) onClose();
      }}
    >
      <div
        className="mbot-cmdk-panel" role="dialog" aria-modal="true"
        aria-label={t('cmdk.dialogAria')} data-testid="command-palette-dialog" onKeyDown={ctrl.handleKeyDown}
      >
        <CommandPaletteSearchHeader
          inputRef={ctrl.inputRef} query={ctrl.query} tab={ctrl.tab}
          archivedCount={ctrl.archivedCount} isSearching={ctrl.isSearching} onChange={ctrl.setQuery}
          onClear={() => { ctrl.setQuery(''); ctrl.inputRef.current?.focus(); }}
          onTabChange={(next) => { ctrl.setTab(next); ctrl.inputRef.current?.focus(); }}
        />
        {ctrl.tab === 'archived' ? (
          <CommandPaletteArchivedList
            listRef={ctrl.listRef} conversations={ctrl.archivedItems} partners={ctrl.partners}
            activeIndex={ctrl.activeIndex} busyId={ctrl.archivedBusyId} hasQuery={ctrl.query.trim().length > 0}
            onHover={ctrl.setActiveIndex} onView={ctrl.viewArchived} onRestore={ctrl.restoreArchived}
          />
        ) : (
          <CommandPaletteList
            listRef={ctrl.listRef} items={ctrl.items} activeIndex={ctrl.activeIndex} importingId={ctrl.importingId}
            onHover={ctrl.setActiveIndex} onSelect={ctrl.runEntry}
          />
        )}
        <CommandPaletteFooter tab={ctrl.tab} />
      </div>
    </div>
  );
}

export function CommandPaletteDialog({ open, onClose }: CommandPaletteDialogProps) {
  return open ? <CommandPaletteContent onClose={onClose} /> : null;
}
