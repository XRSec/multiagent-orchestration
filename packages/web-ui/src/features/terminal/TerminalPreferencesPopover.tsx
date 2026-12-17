/**
 * Purpose: Compact preferences popover for terminal fontSize (11..20), cursorStyle, preferredShellId, and splitMode.
 * Context: Rendered from RightSidebarTerminalTab; consumes tokens.css variables with zero backdrop-filter blur.
 * Exports/Usage: Export TerminalPreferencesPopover from './TerminalPreferencesPopover.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/terminal.ts, ./terminalPreferences.ts.
 */
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Minus, Plus, X } from 'lucide-react';
import type { TerminalShellInfo } from '../../types/terminal.ts';
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  type TerminalCursorStyle,
  type TerminalPreferences,
  type TerminalSplitMode,
} from './terminalPreferences.ts';

export interface TerminalPreferencesPopoverProps {
  readonly open: boolean;
  readonly prefs: TerminalPreferences;
  readonly shells: readonly TerminalShellInfo[];
  readonly onChange: (patch: Partial<TerminalPreferences>) => void;
  readonly onClose: () => void;
}

const CURSOR_STYLE_KEYS: ReadonlyArray<{ id: TerminalCursorStyle; labelKey: string }> = [
  { id: 'block', labelKey: 'terminal.cursorBlock' },
  { id: 'underline', labelKey: 'terminal.cursorUnderline' },
  { id: 'bar', labelKey: 'terminal.cursorBar' },
];

const SPLIT_MODE_KEYS: ReadonlyArray<{ id: TerminalSplitMode; labelKey: string }> = [
  { id: 'single', labelKey: 'terminal.splitSingle' },
  { id: 'horizontal', labelKey: 'terminal.splitHorizontal' },
  { id: 'vertical', labelKey: 'terminal.splitVertical' },
];

function FontSizeRow({ fontSize, onChange }: { fontSize: number; onChange: (size: number) => void }) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-term-prefs-row">
      <span>{t('terminal.fontSizeLabel')}</span>
      <div className="mbot-term-prefs-seg">
        <button type="button" className="mbot-term-icon-btn" aria-label={t('terminal.decreaseFontSize')} disabled={fontSize <= TERMINAL_FONT_SIZE_MIN} data-testid="terminal-pref-font-dec" onClick={() => onChange(fontSize - 1)}>
          <Minus size={12} aria-hidden="true" />
        </button>
        <span className="mbot-term-prefs-val" data-testid="terminal-pref-font-val">{fontSize}px</span>
        <button type="button" className="mbot-term-icon-btn" aria-label={t('terminal.increaseFontSize')} disabled={fontSize >= TERMINAL_FONT_SIZE_MAX} data-testid="terminal-pref-font-inc" onClick={() => onChange(fontSize + 1)}>
          <Plus size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function SegmentedPrefRow<T extends string>({
  label, value, options, testIdPrefix, onSelect,
}: {
  label: string; value: T; options: ReadonlyArray<{ id: T; label: string }>;
  testIdPrefix: string; onSelect: (id: T) => void;
}) {
  return (
    <div className="mbot-term-prefs-row">
      <span>{label}</span>
      <div className="mbot-term-prefs-seg">
        {options.map((opt) => (
          <button
            key={opt.id} type="button" data-testid={`${testIdPrefix}-${opt.id}`}
            className={`mbot-term-pill-btn${value === opt.id ? ' mbot-term-pill-btn--primary' : ''}`}
            onClick={() => onSelect(opt.id)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function TerminalPreferencesPopover({ open, prefs, shells, onChange, onClose }: TerminalPreferencesPopoverProps) {
  const { t } = useTranslation('workspace');
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') onCloseRef.current(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  if (!open) return null;
  const cursorOptions = CURSOR_STYLE_KEYS.map((o) => ({ id: o.id, label: t(o.labelKey as never) }));
  const splitOptions = SPLIT_MODE_KEYS.map((o) => ({ id: o.id, label: t(o.labelKey as never) }));
  return (
    <div className="mbot-term-prefs-popover" role="dialog" aria-label={t('terminal.prefsTitle')} data-testid="terminal-prefs-popover">
      <div className="mbot-term-prefs-popover__head">
        <span>{t('terminal.prefsTitle')}</span>
        <button type="button" className="mbot-term-icon-btn" aria-label={t('terminal.closePrefs')} onClick={onClose}>
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <FontSizeRow fontSize={prefs.fontSize} onChange={(fontSize) => onChange({ fontSize })} />
      <SegmentedPrefRow label={t('terminal.cursorLabel')} value={prefs.cursorStyle} options={cursorOptions} testIdPrefix="terminal-pref-cursor" onSelect={(cursorStyle) => onChange({ cursorStyle })} />
      <SegmentedPrefRow label={t('terminal.splitLabel')} value={prefs.splitMode} options={splitOptions} testIdPrefix="terminal-pref-split" onSelect={(splitMode) => onChange({ splitMode })} />
      {shells.length > 0 ? (
        <div className="mbot-term-prefs-row">
          <span>{t('terminal.defaultShell')}</span>
          <select className="mbot-term-select" aria-label={t('terminal.defaultShell')} data-testid="terminal-pref-shell" value={prefs.preferredShellId} onChange={(e) => onChange({ preferredShellId: e.target.value })}>
            <option value="">{t('terminal.systemDefaultShell')}</option>
            {shells.map((sh) => <option key={sh.id} value={sh.id}>{sh.name}</option>)}
          </select>
        </div>
      ) : null}
    </div>
  );
}
