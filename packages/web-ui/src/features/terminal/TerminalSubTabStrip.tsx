/**
 * Purpose: Multi-shell sub-tab strip, extraDirs repo cwd picker, shell selector, and terminal toolbar controls.
 * Context: Subcomponent of RightSidebarTerminalTab keeping main component under 320 lines and functions <= 50 lines.
 * Exports/Usage: Export TerminalSubTabStrip and TerminalSubTabStripProps from './TerminalSubTabStrip.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/terminal.ts, ./terminalTheme.ts.
 */
import { useTranslation } from 'react-i18next';
import { Columns2, Eraser, FolderOpen, Keyboard, Plus, RotateCw, Rows2, Search, ShieldCheck, SlidersHorizontal, X } from 'lucide-react';
import type { TerminalShellInfo, TerminalTabRecord } from '../../types/terminal.ts';
import type { TerminalSplitMode } from './terminalPreferences.ts';
import { formatTerminalRepoLabel } from './terminalTheme.ts';

export interface TerminalSubTabStripProps {
  readonly tabs: readonly TerminalTabRecord[];
  readonly activeTerminalId: string | null;
  readonly activeRecord: TerminalTabRecord | null;
  readonly shells: readonly TerminalShellInfo[];
  readonly selectedShellId: string;
  readonly repoOptions: readonly string[];
  readonly selectedCwd: string;
  readonly searchOpen: boolean;
  readonly touchBarForced: boolean;
  readonly splitMode: TerminalSplitMode;
  readonly prefsOpen: boolean;
  readonly creating: boolean;
  readonly onSelectTab: (id: string) => void;
  readonly onCloseTab: (id: string) => void;
  readonly onCreateTab: () => void;
  readonly onRestartActive: () => void;
  readonly onClearActive: () => void;
  readonly onToggleSearch: () => void;
  readonly onToggleTouchBar: () => void;
  readonly onCycleSplitMode: () => void;
  readonly onTogglePrefs: () => void;
  readonly onShellChange: (shellId: string) => void;
  readonly onCwdChange: (cwd: string) => void;
}

function getStatusDotClass(tab: TerminalTabRecord): string {
  if (tab.session.status === 'exited') return 'mbot-term-subtab__dot mbot-term-subtab__dot--exited';
  if (tab.connectionState === 'error') return 'mbot-term-subtab__dot mbot-term-subtab__dot--error';
  if (tab.connectionState === 'connecting' || tab.connectionState === 'reconnecting') {
    return 'mbot-term-subtab__dot mbot-term-subtab__dot--warn';
  }
  return 'mbot-term-subtab__dot';
}

function SubTabProgressBar({ tabId, progress }: { tabId: string; progress: TerminalTabRecord['session']['progress'] }) {
  const { t } = useTranslation('workspace');
  if (!progress || progress.state === 'hidden') return null;
  const pct = progress.state === 'indeterminate' ? '45%' : `${progress.progress ?? 100}%`;
  const suffix = progress.progress !== null ? ` (${progress.progress}%)` : '';
  return (
    <span className="mbot-term-subtab__progress" title={t('terminal.progressTitle', { state: progress.state, suffix })} data-testid={`terminal-progress-${tabId}`}>
      <span className={`mbot-term-subtab__progress-fill mbot-term-subtab__progress-fill--${progress.state}`} style={{ width: pct }} />
    </span>
  );
}

function SubTabItem({
  tab,
  index,
  active,
  onSelect,
  onClose,
}: {
  tab: TerminalTabRecord;
  index: number;
  active: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('workspace');
  const label = tab.session.title.trim() || `${tab.session.shellName} ${index + 1}`;
  const displayCwd = tab.session.liveCwd ?? tab.session.cwd;
  return (
    <div className={`mbot-term-subtab${active ? ' mbot-term-subtab--active' : ''}`} data-testid={`terminal-subtab-${tab.session.id}`}>
      <button type="button" className="mbot-term-subtab__btn" title={`${label} · ${displayCwd}`} onClick={onSelect}>
        <span className={getStatusDotClass(tab)} aria-hidden="true" />
        <span className="mbot-term-subtab__label">{label}</span>
        {tab.hasUnreadActivity ? <span className="mbot-term-subtab__unread" aria-label={t('terminal.unreadActivity')} data-testid={`terminal-unread-${tab.session.id}`} /> : null}
      </button>
      <button type="button" className="mbot-term-subtab__close" aria-label={t('terminal.closeTerminalAria', { label })} onClick={onClose}>
        <X size={11} aria-hidden="true" />
      </button>
      <SubTabProgressBar tabId={tab.session.id} progress={tab.session.progress} />
    </div>
  );
}

function TerminalActionButtons(p: Pick<TerminalSubTabStripProps, 'activeRecord' | 'searchOpen' | 'touchBarForced' | 'splitMode' | 'prefsOpen' | 'onRestartActive' | 'onClearActive' | 'onToggleSearch' | 'onToggleTouchBar' | 'onCycleSplitMode' | 'onTogglePrefs'>) {
  const { t } = useTranslation('workspace');
  const SplitIcon = p.splitMode === 'vertical' ? Rows2 : Columns2;
  return (
    <div className="mbot-term-actions">
      {p.activeRecord?.session.useSafeRmShim ? (
        <span className="mbot-term-safe-rm" title={t('terminal.safeRmTooltip')} data-testid="terminal-safe-rm-badge">
          <ShieldCheck size={11} aria-hidden="true" />
          <span className="mbot-term-safe-rm__text">Safe rm</span>
        </span>
      ) : null}
      <button type="button" className="mbot-term-icon-btn" aria-label={t('terminal.restartTerminal')} title={t('terminal.restartCurrent')} disabled={!p.activeRecord} data-testid="terminal-restart-btn" onClick={p.onRestartActive}>
        <RotateCw size={13} aria-hidden="true" />
      </button>
      <button type="button" className="mbot-term-icon-btn" aria-label={t('terminal.clearScreen')} title={t('terminal.clearScreen')} disabled={!p.activeRecord} data-testid="terminal-clear-btn" onClick={p.onClearActive}>
        <Eraser size={13} aria-hidden="true" />
      </button>
      <button type="button" className={`mbot-term-icon-btn${p.searchOpen ? ' mbot-term-icon-btn--active' : ''}`} aria-label={t('terminal.searchAria')} title={t('terminal.searchAria')} disabled={!p.activeRecord} data-testid="terminal-search-toggle-btn" onClick={p.onToggleSearch}>
        <Search size={13} aria-hidden="true" />
      </button>
      <button type="button" className={`mbot-term-icon-btn${p.splitMode !== 'single' ? ' mbot-term-icon-btn--active' : ''}`} aria-label={t('terminal.toggleSplit')} title={t('terminal.splitModeTitle', { mode: p.splitMode })} data-testid="terminal-split-toggle-btn" onClick={p.onCycleSplitMode}>
        <SplitIcon size={13} aria-hidden="true" />
      </button>
      <button type="button" className={`mbot-term-icon-btn${p.touchBarForced ? ' mbot-term-icon-btn--active' : ''}`} aria-label={t('terminal.toggleTouchBar')} title={t('terminal.toggleTouchBar')} data-testid="terminal-touchbar-toggle-btn" onClick={p.onToggleTouchBar}>
        <Keyboard size={13} aria-hidden="true" />
      </button>
      <button type="button" className={`mbot-term-icon-btn${p.prefsOpen ? ' mbot-term-icon-btn--active' : ''}`} aria-label={t('terminal.prefsTitle')} title={t('terminal.prefsTitle')} data-testid="terminal-prefs-toggle-btn" onClick={p.onTogglePrefs}>
        <SlidersHorizontal size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

function TerminalRepoShellPicker(p: Pick<TerminalSubTabStripProps, 'repoOptions' | 'selectedCwd' | 'shells' | 'selectedShellId' | 'onCwdChange' | 'onShellChange'>) {
  const { t } = useTranslation('workspace');
  if (p.repoOptions.length <= 1 && p.shells.length <= 1) return null;
  return (
    <div className="mbot-term-cwd-row">
      <FolderOpen size={12} aria-hidden="true" />
      {p.repoOptions.length > 0 ? (
        <select className="mbot-term-select" aria-label={t('terminal.selectCwdAria')} data-testid="terminal-cwd-select" value={p.selectedCwd} onChange={(e) => p.onCwdChange(e.target.value)}>
          {p.repoOptions.map((dir) => <option key={dir} value={dir} title={dir}>{formatTerminalRepoLabel(dir)}</option>)}
        </select>
      ) : null}
      {p.shells.length > 1 ? (
        <select className="mbot-term-select mbot-term-select--shell" aria-label={t('terminal.selectShellAria')} data-testid="terminal-shell-select" value={p.selectedShellId} onChange={(e) => p.onShellChange(e.target.value)}>
          {p.shells.map((sh) => <option key={sh.id} value={sh.id}>{sh.name}</option>)}
        </select>
      ) : null}
    </div>
  );
}

export function TerminalSubTabStrip(p: TerminalSubTabStripProps) {
  const { t } = useTranslation('workspace');
  return (
    <>
      <div className="mbot-term-strip">
        <div className="mbot-term-tabs" role="tablist" aria-label={t('terminal.tabListAria')}>
          {p.tabs.map((tab, idx) => (
            <SubTabItem
              key={tab.session.id} tab={tab} index={idx} active={tab.session.id === p.activeTerminalId}
              onSelect={() => p.onSelectTab(tab.session.id)} onClose={() => p.onCloseTab(tab.session.id)}
            />
          ))}
        </div>
        <button type="button" className="mbot-term-icon-btn" aria-label={t('terminal.newTerminal')} title={t('terminal.newTerminal')} disabled={p.creating} data-testid="terminal-new-btn" onClick={p.onCreateTab}>
          <Plus size={14} aria-hidden="true" />
        </button>
        <TerminalActionButtons
          activeRecord={p.activeRecord} searchOpen={p.searchOpen} touchBarForced={p.touchBarForced}
          splitMode={p.splitMode} prefsOpen={p.prefsOpen}
          onRestartActive={p.onRestartActive} onClearActive={p.onClearActive}
          onToggleSearch={p.onToggleSearch} onToggleTouchBar={p.onToggleTouchBar}
          onCycleSplitMode={p.onCycleSplitMode} onTogglePrefs={p.onTogglePrefs}
        />
      </div>
      <TerminalRepoShellPicker
        repoOptions={p.repoOptions} selectedCwd={p.selectedCwd} shells={p.shells}
        selectedShellId={p.selectedShellId} onCwdChange={p.onCwdChange} onShellChange={p.onShellChange}
      />
    </>
  );
}
