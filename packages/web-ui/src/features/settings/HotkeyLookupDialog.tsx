/**
 * Purpose: Interactive HotkeyLookupDialog allowing users to press any key combination or search workbench shortcuts.
 * Context: Implements Orca #65100 hotkey lookup modal using hotkeyLookupModel and Cindy Dialog/Badge/Input primitives.
 * Exports/Usage: Export HotkeyLookupDialog and HotkeyLookupDialogProps from './HotkeyLookupDialog.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./hotkeyLookupModel.ts.
 */
import { useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Keyboard, Search, X } from 'lucide-react';
import { Badge, Button, Dialog, Input, type BadgeTone } from '../../components/ui/index.ts';
import {
  SHORTCUT_CATEGORY_LABELS,
  filterShortcutsByQuery,
  formatKeyComboFromEvent,
  lookupShortcutsByCombo,
  type ShortcutCategory,
  type WorkbenchShortcutEntry,
} from './hotkeyLookupModel.ts';

export interface HotkeyLookupDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

const CATEGORY_TONES: Record<ShortcutCategory, BadgeTone> = {
  navigation: 'info',
  chat: 'accent',
  workspace: 'neutral',
  settings: 'outline',
};

function ShortcutKeycaps({ keys }: { readonly keys: readonly string[] }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
      {keys.map((key, idx) => (
        <kbd key={`${key}-${idx}`} className="mbot-cmdk-kbd">{key}</kbd>
      ))}
    </span>
  );
}

function ShortcutResultRow({ entry }: { readonly entry: WorkbenchShortcutEntry }) {
  return (
    <div
      data-testid={`hotkey-row-${entry.id}`}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        padding: '10px 12px',
        borderBottom: '1px solid var(--border-subtle)',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>{entry.title}</span>
          <Badge tone={CATEGORY_TONES[entry.category]} size="xs">
            {SHORTCUT_CATEGORY_LABELS[entry.category]}
          </Badge>
        </div>
        <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{entry.description}</span>
      </div>
      <ShortcutKeycaps keys={entry.displayKeys} />
    </div>
  );
}

function HotkeyCaptureBox(props: {
  readonly capturedCombo: string | null;
  readonly onCapture: (combo: string) => void;
  readonly onFocusChange: (focused: boolean) => void;
}) {
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const combo = formatKeyComboFromEvent(event);
    if (!combo) return;
    event.preventDefault();
    event.stopPropagation();
    props.onCapture(combo);
  };
  const keys = props.capturedCombo ? props.capturedCombo.split('+') : [];
  return (
    <div
      tabIndex={0}
      role="region"
      aria-label="Press any key combination to look up"
      data-testid="hotkey-capture-box"
      onFocus={() => props.onFocusChange(true)}
      onBlur={() => props.onFocusChange(false)}
      onKeyDown={handleKeyDown}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        padding: '10px 14px',
        borderRadius: 'var(--radius-card)',
        border: '1px dashed var(--border-strong, var(--border-subtle))',
        backgroundColor: 'var(--bg-chip)',
        cursor: 'pointer',
      }}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--text-secondary)' }}>
        <Keyboard size={14} aria-hidden="true" />
        <span>{props.capturedCombo ? '已捕获组合键：' : '点击此处并按下任意组合键查询（Press any key combination to look up）'}</span>
      </span>
      {props.capturedCombo ? <ShortcutKeycaps keys={keys} /> : null}
    </div>
  );
}

function HotkeyResultsList({ items }: { readonly items: readonly WorkbenchShortcutEntry[] }) {
  if (items.length === 0) {
    return (
      <div className="mbot-cmdk-empty" data-testid="hotkey-lookup-empty">
        未找到匹配的快捷键，请尝试其他组合键或关键词。
      </div>
    );
  }
  return (
    <div
      data-testid="hotkey-lookup-list"
      style={{
        maxHeight: 320,
        overflowY: 'auto',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-card)',
        backgroundColor: 'var(--bg-elevated)',
      }}
    >
      {items.map((entry) => <ShortcutResultRow key={entry.id} entry={entry} />)}
    </div>
  );
}

function HotkeySearchToolbar(props: {
  readonly query: string;
  readonly hasFilter: boolean;
  readonly onQueryChange: (next: string) => void;
  readonly onClear: () => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <div style={{ flex: '1 1 auto' }}>
        <Input
          size="sm"
          leading={<Search size={13} />}
          placeholder="搜索功能名称、快捷键或分类..."
          value={props.query}
          data-testid="hotkey-search-input"
          onChange={(e) => props.onQueryChange(e.target.value)}
        />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={!props.hasFilter}
        data-testid="hotkey-lookup-clear-btn"
        onClick={props.onClear}
      >
        <X size={13} aria-hidden="true" />
        <span>清除</span>
      </Button>
    </div>
  );
}

export function HotkeyLookupDialog({ open, onClose }: HotkeyLookupDialogProps) {
  const [capturedCombo, setCapturedCombo] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [captureFocused, setCaptureFocused] = useState(false);

  const matched = useMemo(
    () => (capturedCombo ? lookupShortcutsByCombo(capturedCombo) : filterShortcutsByQuery(query)),
    [capturedCombo, query],
  );
  const handleClear = (): void => { setCapturedCombo(null); setQuery(''); };

  const footer = (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 8 }}>
      <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>共匹配 {matched.length} 项快捷键</span>
      <Button type="button" variant="secondary" size="sm" data-testid="hotkey-lookup-close-btn" onClick={onClose}>
        关闭
      </Button>
    </div>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="快捷键查询"
      description="按下任意组合键或输入关键词，快速定位工作台快捷键功能"
      maxWidth="lg"
      closeOnEsc={!captureFocused}
      footer={footer}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="hotkey-lookup-dialog">
        <HotkeyCaptureBox
          capturedCombo={capturedCombo}
          onCapture={(combo) => { setCapturedCombo(combo); setQuery(''); }}
          onFocusChange={setCaptureFocused}
        />
        <HotkeySearchToolbar
          query={query}
          hasFilter={Boolean(capturedCombo) || query.length > 0}
          onQueryChange={(next) => { setCapturedCombo(null); setQuery(next); }}
          onClear={handleClear}
        />
        <HotkeyResultsList items={matched} />
      </div>
    </Dialog>
  );
}
