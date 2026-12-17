/**
 * Purpose: Responsive touch and compact extra-keys bar (Esc, Tab, sticky Ctrl/Alt, arrows, Ctrl+C, Paste) for mobile and narrow terminals.
 * Context: Rendered inside RightSidebarTerminalTab; consumes tokens.css vars via terminal.css with zero glass/blur effects.
 * Exports/Usage: Export TouchModifierState, applyStickyModifiers, resolveTouchKeySequence, and TerminalTouchKeyBar.
 * Prerequisites: React 19, lucide-react, Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste } from 'lucide-react';

export interface TouchModifierState {
  readonly ctrl: boolean;
  readonly alt: boolean;
}

export type TouchKeyActionId =
  | 'esc'
  | 'tab'
  | 'ctrl'
  | 'alt'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'ctrl_c'
  | 'paste';

export interface TerminalTouchKeyBarProps {
  readonly modifiers: TouchModifierState;
  readonly forcedVisible?: boolean;
  readonly disabled?: boolean;
  readonly onModifiersChange: (next: TouchModifierState) => void;
  readonly onSendInput: (data: string) => void;
  readonly onFocusTerminal?: () => void;
}

const ARROW_CODES: Record<'up' | 'down' | 'right' | 'left', string> = {
  up: 'A',
  down: 'B',
  right: 'C',
  left: 'D',
};

function encodeCtrlChar(ch: string): string {
  const code = ch.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  if (ch === ' ') return '\x00';
  return ch;
}

export function applyStickyModifiers(
  input: string,
  modifiers: TouchModifierState,
): { readonly data: string; readonly nextModifiers: TouchModifierState } {
  if (!input || (!modifiers.ctrl && !modifiers.alt)) {
    return { data: input, nextModifiers: modifiers };
  }
  let out = input;
  if (modifiers.ctrl && input.length === 1) {
    out = encodeCtrlChar(input);
  }
  if (modifiers.alt) {
    out = `\x1b${out}`;
  }
  return { data: out, nextModifiers: { ctrl: false, alt: false } };
}

const SIMPLE_TOUCH_SEQUENCES: Partial<Record<TouchKeyActionId, string>> = {
  esc: '\x1b',
  ctrl_c: '\x03',
};

function resolveArrowSequence(keyId: keyof typeof ARROW_CODES, modifiers: TouchModifierState): string {
  const suffix = ARROW_CODES[keyId];
  const modBits = (modifiers.ctrl ? 4 : 0) + (modifiers.alt ? 2 : 0);
  const modParam = modBits > 0 ? String(modBits + 1) : '';
  return modParam ? `\x1b[1;${modParam}${suffix}` : `\x1b[${suffix}`;
}

export function resolveTouchKeySequence(
  keyId: TouchKeyActionId,
  modifiers: TouchModifierState,
): { readonly data: string | null; readonly nextModifiers: TouchModifierState } {
  if (keyId === 'ctrl' || keyId === 'alt') {
    return { data: null, nextModifiers: { ...modifiers, [keyId]: !modifiers[keyId] } };
  }
  const cleared: TouchModifierState = { ctrl: false, alt: false };
  if (keyId === 'tab') return { data: modifiers.alt ? '\x1b\t' : '\t', nextModifiers: cleared };
  const simple = SIMPLE_TOUCH_SEQUENCES[keyId];
  if (simple) return { data: simple, nextModifiers: cleared };
  if (keyId in ARROW_CODES) {
    return { data: resolveArrowSequence(keyId as keyof typeof ARROW_CODES, modifiers), nextModifiers: cleared };
  }
  return { data: null, nextModifiers: modifiers };
}

async function readClipboardPaste(onPaste: (text: string) => void): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return;
  try {
    const text = await navigator.clipboard.readText();
    if (text) onPaste(text);
  } catch {
    // Ignore clipboard permission errors on restricted contexts.
  }
}

export function TerminalTouchKeyBar({
  modifiers,
  forcedVisible = false,
  disabled = false,
  onModifiersChange,
  onSendInput,
  onFocusTerminal,
}: TerminalTouchKeyBarProps) {
  const { t } = useTranslation('workspace');
  const triggerKey = (keyId: TouchKeyActionId): void => {
    if (disabled) return;
    if (keyId === 'paste') {
      void readClipboardPaste((text) => { onSendInput(text); onFocusTerminal?.(); });
      return;
    }
    const { data, nextModifiers } = resolveTouchKeySequence(keyId, modifiers);
    onModifiersChange(nextModifiers);
    if (data) onSendInput(data);
    onFocusTerminal?.();
  };

  return (
    <div
      className={`mbot-term-touchbar${forcedVisible ? ' mbot-term-touchbar--forced' : ''}`}
      role="toolbar"
      aria-label={t('terminal.touchBarAria')}
      data-testid="terminal-touch-keybar"
    >
      <button type="button" className="mbot-term-key" disabled={disabled} data-testid="term-key-esc" onClick={() => triggerKey('esc')}>Esc</button>
      <button type="button" className="mbot-term-key" disabled={disabled} data-testid="term-key-tab" onClick={() => triggerKey('tab')}>Tab</button>
      <button type="button" className={`mbot-term-key${modifiers.ctrl ? ' mbot-term-key--active' : ''}`} aria-pressed={modifiers.ctrl} disabled={disabled} data-testid="term-key-ctrl" onClick={() => triggerKey('ctrl')}>Ctrl</button>
      <button type="button" className={`mbot-term-key${modifiers.alt ? ' mbot-term-key--active' : ''}`} aria-pressed={modifiers.alt} disabled={disabled} data-testid="term-key-alt" onClick={() => triggerKey('alt')}>Alt</button>
      <button type="button" className="mbot-term-key mbot-term-key--danger" disabled={disabled} data-testid="term-key-ctrl-c" onClick={() => triggerKey('ctrl_c')}>^C</button>
      <button type="button" className="mbot-term-key mbot-term-key--icon" aria-label={t('terminal.keyUp')} disabled={disabled} data-testid="term-key-up" onClick={() => triggerKey('up')}><ArrowUp size={13} aria-hidden="true" /></button>
      <button type="button" className="mbot-term-key mbot-term-key--icon" aria-label={t('terminal.keyDown')} disabled={disabled} data-testid="term-key-down" onClick={() => triggerKey('down')}><ArrowDown size={13} aria-hidden="true" /></button>
      <button type="button" className="mbot-term-key mbot-term-key--icon" aria-label={t('terminal.keyLeft')} disabled={disabled} data-testid="term-key-left" onClick={() => triggerKey('left')}><ArrowLeft size={13} aria-hidden="true" /></button>
      <button type="button" className="mbot-term-key mbot-term-key--icon" aria-label={t('terminal.keyRight')} disabled={disabled} data-testid="term-key-right" onClick={() => triggerKey('right')}><ArrowRight size={13} aria-hidden="true" /></button>
      <button type="button" className="mbot-term-key" aria-label={t('terminal.paste')} disabled={disabled} data-testid="term-key-paste" onClick={() => triggerKey('paste')}><ClipboardPaste size={12} aria-hidden="true" /><span>{t('terminal.paste')}</span></button>
    </div>
  );
}
