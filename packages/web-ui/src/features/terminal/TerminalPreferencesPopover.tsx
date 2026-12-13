/**
 * Purpose: Compact preferences popover for terminal fontSize (11..20), cursorStyle, preferredShellId, and splitMode.
 * Context: Rendered from RightSidebarTerminalTab; consumes tokens.css variables with zero backdrop-filter blur.
 * Exports/Usage: Export TerminalPreferencesPopover from './TerminalPreferencesPopover.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/terminal.ts, ./terminalPreferences.ts.
 */
import { useEffect, useRef } from 'react';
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

const CURSOR_STYLES: ReadonlyArray<{ id: TerminalCursorStyle; label: string }> = [
  { id: 'block', label: '方块' },
  { id: 'underline', label: '下划线' },
  { id: 'bar', label: '竖线' },
];

const SPLIT_MODES: ReadonlyArray<{ id: TerminalSplitMode; label: string }> = [
  { id: 'single', label: '单窗' },
  { id: 'horizontal', label: '左右分屏' },
  { id: 'vertical', label: '上下分屏' },
];

function FontSizeRow({ fontSize, onChange }: { fontSize: number; onChange: (size: number) => void }) {
  return (
    <div className="mbot-term-prefs-row">
      <span>字号</span>
      <div className="mbot-term-prefs-seg">
        <button type="button" className="mbot-term-icon-btn" aria-label="减小字号" disabled={fontSize <= TERMINAL_FONT_SIZE_MIN} data-testid="terminal-pref-font-dec" onClick={() => onChange(fontSize - 1)}>
          <Minus size={12} aria-hidden="true" />
        </button>
        <span className="mbot-term-prefs-val" data-testid="terminal-pref-font-val">{fontSize}px</span>
        <button type="button" className="mbot-term-icon-btn" aria-label="增大字号" disabled={fontSize >= TERMINAL_FONT_SIZE_MAX} data-testid="terminal-pref-font-inc" onClick={() => onChange(fontSize + 1)}>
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
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') onCloseRef.current(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  if (!open) return null;
  return (
    <div className="mbot-term-prefs-popover" role="dialog" aria-label="终端偏好设置" data-testid="terminal-prefs-popover">
      <div className="mbot-term-prefs-popover__head">
        <span>终端偏好设置</span>
        <button type="button" className="mbot-term-icon-btn" aria-label="关闭设置" onClick={onClose}>
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <FontSizeRow fontSize={prefs.fontSize} onChange={(fontSize) => onChange({ fontSize })} />
      <SegmentedPrefRow label="光标" value={prefs.cursorStyle} options={CURSOR_STYLES} testIdPrefix="terminal-pref-cursor" onSelect={(cursorStyle) => onChange({ cursorStyle })} />
      <SegmentedPrefRow label="分屏" value={prefs.splitMode} options={SPLIT_MODES} testIdPrefix="terminal-pref-split" onSelect={(splitMode) => onChange({ splitMode })} />
      {shells.length > 0 ? (
        <div className="mbot-term-prefs-row">
          <span>默认 Shell</span>
          <select className="mbot-term-select" aria-label="默认 Shell" data-testid="terminal-pref-shell" value={prefs.preferredShellId} onChange={(e) => onChange({ preferredShellId: e.target.value })}>
            <option value="">系统默认</option>
            {shells.map((sh) => <option key={sh.id} value={sh.id}>{sh.name}</option>)}
          </select>
        </div>
      ) : null}
    </div>
  );
}
