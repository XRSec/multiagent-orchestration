/**
 * Purpose: Right-sidebar integrated Terminal panel with multi-shell tabs, 2-pane split layout, IME preview, and preferences.
 * Context: Keep-alive tab inside WorkspaceHubPane; imports xterm.css and terminal.css here only (never in pure TS stores/pools).
 * Exports/Usage: Export RightSidebarTerminalTab, RightSidebarTerminalTabProps, resolveSplitVisibleIds, cycleTerminalSplitMode.
 * Prerequisites: React 19, @xterm/xterm, ../../store/daemonStore.ts, ../chat/selectionQuoteModel.ts, ../workspace-hub/*.
 */
import '@xterm/xterm/css/xterm.css';
import './terminal.css';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Terminal as TerminalIcon } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { toScopeKey } from '../../types/index.ts';
import type { TerminalTabRecord } from '../../types/terminal.ts';
import { appendQuotedSnippetToDraft } from '../chat/selectionQuoteModel.ts';
import { requestComposerFocus } from '../composer/composerFocusBus.ts';
import { stageSideQuestionQuote } from '../workspace-hub/btwStore.ts';
import { openRightSidebarTab } from '../workspace-hub/workspaceHubStore.ts';
import { TerminalImePreview } from './TerminalImePreview.tsx';
import { TerminalSearchBar, TerminalSelectionBar, TerminalStatusOverlay } from './TerminalOverlays.tsx';
import { TerminalPreferencesPopover } from './TerminalPreferencesPopover.tsx';
import { TerminalSubTabStrip } from './TerminalSubTabStrip.tsx';
import { TerminalTouchKeyBar } from './TerminalTouchKeyBar.tsx';
import { updateTerminalPreferences, useTerminalPreferences, type TerminalSplitMode } from './terminalPreferences.ts';
import { useConversationTerminalState, useTerminalStore } from './terminalStore.ts';
import { collectTerminalRepoOptions } from './terminalTheme.ts';
import { useTerminalLifecycle } from './useTerminalLifecycle.ts';
import type { XtermTerminalLike } from './xtermPool.ts';

export interface RightSidebarTerminalTabProps {
  readonly active: boolean;
  readonly baseUrl: string;
  readonly cwd: string;
  readonly extraDirs?: readonly string[];
  readonly conversationId: string | null;
}

export function cycleTerminalSplitMode(mode: TerminalSplitMode): TerminalSplitMode {
  if (mode === 'single') return 'horizontal';
  if (mode === 'horizontal') return 'vertical';
  return 'single';
}

export function resolveSplitVisibleIds(
  tabs: readonly TerminalTabRecord[],
  activeTerminalId: string | null,
  splitMode: TerminalSplitMode,
): string[] {
  if (tabs.length === 0) return [];
  const primary = activeTerminalId && tabs.some((t) => t.session.id === activeTerminalId)
    ? activeTerminalId
    : tabs[0].session.id;
  if (splitMode === 'single' || tabs.length === 1) return [primary];
  const partner = tabs.find((t) => t.session.id !== primary)?.session.id;
  if (!partner) return [primary];
  return primary === tabs[0].session.id ? [primary, partner] : [tabs[0].session.id, primary];
}

function sendTerminalQuoteToComposer(conversationId: string, threadId: string | null, selection: string): void {
  const scopeKey = toScopeKey(conversationId, threadId);
  const currentDraft = daemonStore.getState().draftsByScope[scopeKey] ?? '';
  daemonStore.setDraft(conversationId, threadId, appendQuotedSnippetToDraft(currentDraft, selection));
  requestComposerFocus(scopeKey);
}

function sendTerminalQuoteToBtw(conversationId: string, selection: string): void {
  stageSideQuestionQuote(conversationId, selection);
  openRightSidebarTab('btw');
}

function TerminalEmptyStage({
  conversationId, loading, errorMessage, onCreate,
}: {
  conversationId: string | null; loading: boolean; errorMessage: string | null; onCreate: () => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-term-empty" data-testid="terminal-empty-stage">
      <TerminalIcon size={24} aria-hidden="true" />
      {!conversationId ? (
        <span>{t('terminal.selectConvHint')}</span>
      ) : loading ? (
        <span>{t('terminal.connectingSession')}</span>
      ) : (
        <>
          <span>{errorMessage || t('terminal.noActiveSession')}</span>
          <button type="button" className="mbot-term-pill-btn mbot-term-pill-btn--primary" data-testid="terminal-empty-create-btn" onClick={onCreate}>{t('terminal.newTerminal')}</button>
        </>
      )}
    </div>
  );
}

function useTerminalTabUiControls(
  conversationId: string | null, cwd: string, extraDirs: readonly string[], defaultShellId: string, preferredShellId: string,
) {
  const repoOptions = useMemo(() => collectTerminalRepoOptions(cwd, extraDirs), [cwd, extraDirs]);
  const [selectedCwd, setSelectedCwd] = useState<string>(() => repoOptions[0] ?? '');
  const [selectedShellId, setSelectedShellId] = useState<string>(() => preferredShellId || defaultShellId);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [touchBarForced, setTouchBarForced] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);

  useEffect(() => { setSelectedCwd(repoOptions[0] ?? ''); }, [conversationId, repoOptions]);
  useEffect(() => {
    const target = preferredShellId || defaultShellId;
    if (!selectedShellId && target) setSelectedShellId(target);
  }, [selectedShellId, preferredShellId, defaultShellId]);

  return {
    repoOptions, selectedCwd, setSelectedCwd, selectedShellId, setSelectedShellId,
    searchOpen, setSearchOpen, searchQuery, setSearchQuery, touchBarForced, setTouchBarForced,
    prefsOpen, setPrefsOpen,
  };
}

function TerminalPaneItem({
  tab, shown, focused, activeTerminal, activeContainer, activePanel, registerSlot, onSelectPane,
}: {
  tab: TerminalTabRecord; shown: boolean; focused: boolean;
  activeTerminal: XtermTerminalLike | null; activeContainer: HTMLDivElement | null; activePanel: boolean;
  registerSlot: (id: string, el: HTMLDivElement | null) => void; onSelectPane: (id: string) => void;
}) {
  const slotRef = useCallback((el: HTMLDivElement | null) => registerSlot(tab.session.id, el), [registerSlot, tab.session.id]);
  return (
    <div
      className={`mbot-term-pane${focused ? ' mbot-term-pane--focused' : ''}`}
      style={{ display: shown ? 'block' : 'none' }}
      data-testid={`terminal-viewport-${tab.session.id}`}
      onMouseDown={() => { if (!focused) onSelectPane(tab.session.id); }}
    >
      <div ref={slotRef} className="mbot-term-slot" />
      {focused && shown ? <TerminalImePreview terminal={activeTerminal} container={activeContainer} active={activePanel} /> : null}
    </div>
  );
}

function TerminalViewportStage({
  conversationId, activeThreadId, loading, errorMessage, tabs, activeId, visibleIds, splitMode, activeRecord,
  activeTerminal, activeContainer, activePanel, selectionText, registerSlot, onSelectPane, onCreate, onRestart, onClose, onClearSelection,
}: {
  conversationId: string | null; activeThreadId: string | null; loading: boolean; errorMessage: string | null;
  tabs: readonly TerminalTabRecord[]; activeId: string | null; visibleIds: readonly string[];
  splitMode: TerminalSplitMode; activeRecord: TerminalTabRecord | null;
  activeTerminal: XtermTerminalLike | null; activeContainer: HTMLDivElement | null; activePanel: boolean; selectionText: string;
  registerSlot: (id: string, el: HTMLDivElement | null) => void;
  onSelectPane: (id: string) => void; onCreate: () => void; onRestart: () => void; onClose: () => void; onClearSelection: () => void;
}) {
  const { t } = useTranslation('workspace');
  const stageCls = splitMode === 'single' ? 'mbot-term-stage' : `mbot-term-stage mbot-term-stage--split-${splitMode}`;
  return (
    <div className={stageCls} data-split-mode={splitMode}>
      {tabs.length === 0 ? (
        <TerminalEmptyStage conversationId={conversationId} loading={loading} errorMessage={errorMessage} onCreate={onCreate} />
      ) : (
        tabs.map((tab) => (
          <TerminalPaneItem
            key={tab.session.id} tab={tab} shown={visibleIds.includes(tab.session.id)} focused={tab.session.id === activeId}
            activeTerminal={activeTerminal} activeContainer={activeContainer} activePanel={activePanel}
            registerSlot={registerSlot} onSelectPane={onSelectPane}
          />
        ))
      )}
      {splitMode !== 'single' && tabs.length === 1 ? (
        <div className="mbot-term-split-hint" data-testid="terminal-split-empty-pane">
          <button type="button" className="mbot-term-pill-btn" data-testid="terminal-split-create-btn" onClick={onCreate}>
            <Plus size={12} aria-hidden="true" /><span>{t('terminal.newSplitTerminal')}</span>
          </button>
        </div>
      ) : null}
      {conversationId ? (
        <TerminalSelectionBar
          selectionText={selectionText}
          onSendToComposer={() => { sendTerminalQuoteToComposer(conversationId, activeThreadId, selectionText); onClearSelection(); }}
          onSendToBtw={() => { sendTerminalQuoteToBtw(conversationId, selectionText); onClearSelection(); }}
          onClearSelection={onClearSelection}
        />
      ) : null}
      <TerminalStatusOverlay record={activeRecord} onRestart={onRestart} onClose={onClose} />
    </div>
  );
}

function TerminalSearchSlot({
  activeId, pool, searchOpen, searchQuery, onQueryChange, onCloseSearch,
}: {
  activeId: string | null; pool: ReturnType<typeof useTerminalLifecycle>['poolRef']['current'];
  searchOpen: boolean; searchQuery: string; onQueryChange: (q: string) => void; onCloseSearch: () => void;
}) {
  if (!searchOpen || !activeId) return null;
  return (
    <TerminalSearchBar
      query={searchQuery}
      onQueryChange={(q) => { onQueryChange(q); if (q) pool?.findNext(activeId, q); else pool?.clearSearch(activeId); }}
      onFindPrev={() => { if (searchQuery) pool?.findPrevious(activeId, searchQuery); }}
      onFindNext={() => { if (searchQuery) pool?.findNext(activeId, searchQuery); }}
      onClose={() => { onCloseSearch(); pool?.clearSearch(activeId); }}
    />
  );
}

function useTerminalTabPanelState(p: RightSidebarTerminalTabProps) {
  const theme = useDaemonStore((s) => s.theme);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const storeRoot = useTerminalStore();
  const termState = useConversationTerminalState(p.conversationId);
  const prefs = useTerminalPreferences();
  const ctrl = useTerminalTabUiControls(p.conversationId, p.cwd, p.extraDirs ?? [], storeRoot.defaultShellId, prefs.preferredShellId);
  const visibleIds = useMemo(() => resolveSplitVisibleIds(termState.tabs, termState.activeTerminalId, prefs.splitMode), [termState.tabs, termState.activeTerminalId, prefs.splitMode]);
  const life = useTerminalLifecycle({
    active: p.active, baseUrl: p.baseUrl, conversationId: p.conversationId, selectedCwd: ctrl.selectedCwd,
    selectedShellId: ctrl.selectedShellId, extraDirs: p.extraDirs ?? [], themeKey: theme, tabs: termState.tabs,
    activeTerminalId: termState.activeTerminalId, visibleIds, fontSize: prefs.fontSize, cursorStyle: prefs.cursorStyle,
    shellsLoaded: storeRoot.shells.length > 0,
  });
  const activeRecord = termState.tabs.find((t) => t.session.id === termState.activeTerminalId) ?? null;
  const activeId = activeRecord?.session.id ?? null;
  const clearSelection = (): void => { if (activeId) life.poolRef.current?.clearSelection(activeId); life.setSelectionText(''); };
  return { activeThreadId, storeRoot, termState, prefs, ctrl, visibleIds, life, activeRecord, activeId, clearSelection };
}

export function RightSidebarTerminalTab(props: RightSidebarTerminalTabProps) {
  const m = useTerminalTabPanelState(props);
  const { active, conversationId } = props;
  return (
    <div className="mbot-rs-tabpanel mbot-term-panel" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-terminal">
      <TerminalSubTabStrip
        tabs={m.termState.tabs} activeTerminalId={m.termState.activeTerminalId} activeRecord={m.activeRecord}
        shells={m.storeRoot.shells} selectedShellId={m.ctrl.selectedShellId} repoOptions={m.ctrl.repoOptions}
        selectedCwd={m.ctrl.selectedCwd} searchOpen={m.ctrl.searchOpen} touchBarForced={m.ctrl.touchBarForced}
        splitMode={m.prefs.splitMode} prefsOpen={m.ctrl.prefsOpen} creating={m.life.creating}
        onSelectTab={m.life.handleSelectTab} onCloseTab={(id) => void m.life.handleCloseTab(id)}
        onCreateTab={() => void m.life.handleCreate()} onRestartActive={() => { if (m.activeId) void m.life.handleRestartTab(m.activeId); }}
        onClearActive={() => { if (m.activeId) m.life.poolRef.current?.clear(m.activeId); }}
        onToggleSearch={() => m.ctrl.setSearchOpen((prev) => { if (prev && m.activeId) m.life.poolRef.current?.clearSearch(m.activeId); return !prev; })}
        onToggleTouchBar={() => m.ctrl.setTouchBarForced((prev) => !prev)}
        onCycleSplitMode={() => updateTerminalPreferences({ splitMode: cycleTerminalSplitMode(m.prefs.splitMode) })}
        onTogglePrefs={() => m.ctrl.setPrefsOpen((prev) => !prev)} onShellChange={m.ctrl.setSelectedShellId} onCwdChange={m.ctrl.setSelectedCwd}
      />
      <TerminalPreferencesPopover
        open={m.ctrl.prefsOpen} prefs={m.prefs} shells={m.storeRoot.shells} onClose={() => m.ctrl.setPrefsOpen(false)}
        onChange={(patch) => { updateTerminalPreferences(patch); if (patch.preferredShellId !== undefined) m.ctrl.setSelectedShellId(patch.preferredShellId || m.storeRoot.defaultShellId); }}
      />
      <TerminalSearchSlot
        activeId={m.activeId} pool={m.life.poolRef.current} searchOpen={m.ctrl.searchOpen} searchQuery={m.ctrl.searchQuery}
        onQueryChange={m.ctrl.setSearchQuery} onCloseSearch={() => m.ctrl.setSearchOpen(false)}
      />
      <TerminalViewportStage
        conversationId={conversationId} activeThreadId={m.activeThreadId} loading={m.termState.loading} errorMessage={m.termState.errorMessage}
        tabs={m.termState.tabs} activeId={m.activeId} visibleIds={m.visibleIds} splitMode={m.prefs.splitMode} activeRecord={m.activeRecord}
        activeTerminal={m.activeId ? m.life.poolRef.current?.getTerminal(m.activeId) ?? null : null}
        activeContainer={m.activeId ? m.life.slotsRef.current.get(m.activeId) ?? null : null} activePanel={active}
        selectionText={m.life.selectionText} registerSlot={m.life.registerSlot} onSelectPane={m.life.handleSelectTab}
        onCreate={() => void m.life.handleCreate()} onClearSelection={m.clearSelection}
        onRestart={() => { if (m.activeId) void m.life.handleRestartTab(m.activeId); }} onClose={() => { if (m.activeId) void m.life.handleCloseTab(m.activeId); }}
      />
      <TerminalTouchKeyBar
        modifiers={m.life.modifiers} forcedVisible={m.ctrl.touchBarForced} disabled={!m.activeRecord || m.activeRecord.session.status === 'exited'}
        onModifiersChange={m.life.setModifiers} onSendInput={m.life.sendActiveInput} onFocusTerminal={() => { if (m.activeId) m.life.poolRef.current?.focus(m.activeId); }}
      />
    </div>
  );
}
