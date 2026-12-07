/**
 * Purpose: Cindy-style Cmd+K / Ctrl+K Command Palette & Quick Switcher for @multiagent/web-ui.
 * Context: Unifies search across existing conversations, partners, unimported external sessions, and workbench quick actions.
 * Exports/Usage: Export CommandPaletteDialog and CommandPaletteDialogProps for App.tsx.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./sidebarShortcutsModel.ts, ./commandPaletteHelpers.tsx.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  buildCommandPaletteEntries,
  filterCommandPaletteEntries,
  type CommandPaletteEntry,
} from './sidebarShortcutsModel.ts';
import {
  CommandPaletteRow,
  SECTION_LABELS,
  executePaletteEntry,
  importAndOpenCandidate,
  toPaletteImportCandidates,
} from './commandPaletteHelpers.tsx';

export interface CommandPaletteDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

function CommandPaletteSearchHeader({
  inputRef,
  query,
  onChange,
  onClear,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  onChange: (value: string) => void;
  onClear: () => void;
}) {
  return (
    <div className="mbot-cmdk-search">
      <Search size={16} className="mbot-cmdk-search__icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="mbot-cmdk-search__input"
        value={query}
        onChange={(event) => onChange(event.target.value)}
        placeholder="搜索对话、外部历史、伙伴或操作…（> 动作 · @ 伙伴 · # 对话）"
        aria-label="搜索对话、外部历史、伙伴或操作"
      />
      {query ? (
        <button type="button" className="mbot-cmdk-search__clear" aria-label="清空搜索" onClick={onClear}>
          <X size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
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
  items: readonly CommandPaletteEntry[];
  activeIndex: number;
  importingId: string | null;
  onHover: (index: number) => void;
  onSelect: (entry: CommandPaletteEntry, jumpToHub?: boolean) => void;
}) {
  if (items.length === 0) {
    return (
      <div ref={listRef} className="mbot-cmdk-list" role="listbox">
        <div className="mbot-cmdk-empty">未找到匹配的对话、历史或操作</div>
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
                {SECTION_LABELS[item.section]}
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

function CommandPaletteFooter() {
  return (
    <div className="mbot-cmdk-footer">
      <span className="mbot-cmdk-footer__keys">
        <span className="mbot-cmdk-footer__hint">
          <kbd className="mbot-cmdk-kbd">↑↓</kbd> 导航
        </span>
        <span className="mbot-cmdk-footer__hint">
          <kbd className="mbot-cmdk-kbd">↵</kbd> 执行 / 导入
        </span>
        <span className="mbot-cmdk-footer__hint">
          <kbd className="mbot-cmdk-kbd">Esc</kbd> 关闭
        </span>
      </span>
      <span>&gt; 动作 · @ 伙伴 · # 对话</span>
    </div>
  );
}

function usePaletteKeyboard(
  items: readonly CommandPaletteEntry[],
  activeIndex: number,
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>,
  onRun: (entry: CommandPaletteEntry | undefined, jumpToHub?: boolean) => void,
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
    if (isNext && items.length > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % items.length);
    } else if (isPrev && items.length > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      onRun(items[activeIndex], event.shiftKey);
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
  useEffect(() => setActiveIndex(0), [query, setActiveIndex]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-cmdk-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, listRef]);
}

function useCommandPaletteController(onClose: () => void) {
  const conversations = useDaemonStore((s) => s.conversations);
  const partners = useDaemonStore((s) => s.partners);
  const importScan = useDaemonStore((s) => s.importScan);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [importingId, setImportingId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const priorFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const executedRef = useRef(false);
  const importingRef = useRef(false);

  const importCandidates = useMemo(() => toPaletteImportCandidates(importScan), [importScan]);
  const allEntries = useMemo(
    () => buildCommandPaletteEntries({ conversations, partners, activeConversationId, importCandidates }),
    [conversations, partners, activeConversationId, importCandidates],
  );
  const items = useMemo(() => filterCommandPaletteEntries(allEntries, query), [allEntries, query]);
  usePaletteScanAndFocus(inputRef, listRef, executedRef, priorFocusRef, importScan, query, activeIndex, setActiveIndex);

  const runEntry = useCallback(
    (entry: CommandPaletteEntry | undefined, jumpToHub = false) => {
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
      requestAnimationFrame(() => {
        void executePaletteEntry(entry, { activeConversationId, conversations, partners, defaultCwd, jumpToHub });
      });
    },
    [activeConversationId, conversations, defaultCwd, onClose, partners],
  );
  const handleKeyDown = usePaletteKeyboard(items, activeIndex, setActiveIndex, runEntry, () => {
    if (!importingRef.current) onClose();
  });
  return { query, setQuery, activeIndex, setActiveIndex, importingId, inputRef, listRef, items, runEntry, handleKeyDown };
}

function CommandPaletteContent({ onClose }: { onClose: () => void }) {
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
        className="mbot-cmdk-panel"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板与快速切换"
        data-testid="command-palette-dialog"
        onKeyDown={ctrl.handleKeyDown}
      >
        <CommandPaletteSearchHeader
          inputRef={ctrl.inputRef}
          query={ctrl.query}
          onChange={ctrl.setQuery}
          onClear={() => {
            ctrl.setQuery('');
            ctrl.inputRef.current?.focus();
          }}
        />
        <CommandPaletteList
          listRef={ctrl.listRef}
          items={ctrl.items}
          activeIndex={ctrl.activeIndex}
          importingId={ctrl.importingId}
          onHover={ctrl.setActiveIndex}
          onSelect={ctrl.runEntry}
        />
        <CommandPaletteFooter />
      </div>
    </div>
  );
}

export function CommandPaletteDialog({ open, onClose }: CommandPaletteDialogProps) {
  return open ? <CommandPaletteContent onClose={onClose} /> : null;
}
