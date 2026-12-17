/**
 * Purpose: Workbench keyboard shortcut registry, key-combo normalizer, event formatter, and lookup helpers.
 * Context: Powers the interactive HotkeyLookupDialog (Orca #65100) for pressing any key combination or searching actions.
 * Exports/Usage: Export WORKBENCH_SHORTCUT_REGISTRY, normalizeKeyCombo, formatKeyComboFromEvent, lookupShortcutsByCombo, filterShortcutsByQuery.
 * Prerequisites: Pure TypeScript (erasableSyntaxOnly: true, zero DOM dependency).
 */

import { i18n } from '../../i18n/index.ts';

export type ShortcutCategory = 'navigation' | 'chat' | 'workspace' | 'settings';

export interface WorkbenchShortcutEntry {
  readonly id: string;
  readonly combo: string;
  readonly displayKeys: readonly string[];
  readonly title: string;
  readonly description: string;
  readonly category: ShortcutCategory;
  readonly aliases?: readonly string[];
}

export interface KeyComboEventLike {
  readonly key: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
}

type ShortcutItemId =
  | 'command-palette'
  | 'open-settings'
  | 'focus-cycle-next'
  | 'focus-cycle-prev'
  | 'send-message'
  | 'insert-newline'
  | 'escape-close'
  | 'new-group'
  | 'new-conversation'
  | 'toggle-sidebar'
  | 'attention-inbox'
  | 'toggle-terminal'
  | 'archive-conversation';

function createShortcutEntry(
  id: ShortcutItemId,
  combo: string,
  displayKeys: readonly string[],
  category: ShortcutCategory,
  aliases?: readonly string[],
): WorkbenchShortcutEntry {
  return {
    id,
    combo,
    displayKeys,
    get title() { return i18n.t(`settings:hotkeys.items.${id}.title`); },
    get description() { return i18n.t(`settings:hotkeys.items.${id}.description`); },
    category,
    ...(aliases ? { aliases } : {}),
  };
}

export const SHORTCUT_CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  get navigation() { return i18n.t('settings:hotkeys.categories.navigation'); },
  get chat() { return i18n.t('settings:hotkeys.categories.chat'); },
  get workspace() { return i18n.t('settings:hotkeys.categories.workspace'); },
  get settings() { return i18n.t('settings:hotkeys.categories.settings'); },
};

export const WORKBENCH_SHORTCUT_REGISTRY: readonly WorkbenchShortcutEntry[] = [
  createShortcutEntry('command-palette', 'Mod+K', ['⌘/Ctrl', 'K'], 'navigation'),
  createShortcutEntry('open-settings', 'Mod+,', ['⌘/Ctrl', ','], 'settings'),
  createShortcutEntry('focus-cycle-next', 'F6', ['F6'], 'navigation'),
  createShortcutEntry('focus-cycle-prev', 'Shift+F6', ['Shift', 'F6'], 'navigation'),
  createShortcutEntry('send-message', 'Mod+Enter', ['⌘/Ctrl', 'Enter'], 'chat', ['Enter']),
  createShortcutEntry('insert-newline', 'Shift+Enter', ['Shift', 'Enter'], 'chat'),
  createShortcutEntry('escape-close', 'Esc', ['Esc'], 'navigation'),
  createShortcutEntry('new-group', 'Mod+Shift+N', ['⌘/Ctrl', 'Shift', 'N'], 'chat'),
  createShortcutEntry('new-conversation', 'Mod+N', ['⌘/Ctrl', 'N'], 'chat', ['Mod+Shift+O']),
  createShortcutEntry('toggle-sidebar', 'Mod+\\', ['⌘/Ctrl', '\\'], 'workspace'),
  createShortcutEntry('attention-inbox', 'Mod+Shift+.', ['⌘/Ctrl', 'Shift', '.'], 'navigation'),
  createShortcutEntry('toggle-terminal', 'Ctrl+`', ['Ctrl', '`'], 'workspace'),
  createShortcutEntry('archive-conversation', 'Mod+E', ['⌘/Ctrl', 'E'], 'workspace'),
];

const MODIFIER_ORDER = ['Mod', 'Ctrl', 'Alt', 'Shift'] as const;

const MODIFIER_ALIASES: Record<string, (typeof MODIFIER_ORDER)[number]> = {
  mod: 'Mod', cmd: 'Mod', command: 'Mod', meta: 'Mod', super: 'Mod', 'cmd/ctrl': 'Mod', 'ctrl/cmd': 'Mod', '⌘': 'Mod',
  ctrl: 'Ctrl', control: 'Ctrl', '⌃': 'Ctrl',
  alt: 'Alt', option: 'Alt', opt: 'Alt', '⌥': 'Alt',
  shift: 'Shift', '⇧': 'Shift',
};

const KEY_ALIASES: Record<string, string> = {
  escape: 'Esc', esc: 'Esc',
  enter: 'Enter', return: 'Enter', '↵': 'Enter',
  space: 'Space', spacebar: 'Space',
  up: 'ArrowUp', arrowup: 'ArrowUp',
  down: 'ArrowDown', arrowdown: 'ArrowDown',
  left: 'ArrowLeft', arrowleft: 'ArrowLeft',
  right: 'ArrowRight', arrowright: 'ArrowRight',
  comma: ',', plus: '+',
  backspace: 'Backspace', '⌫': 'Backspace',
  delete: 'Delete', del: 'Delete', tab: 'Tab',
};

const IGNORED_CAPTURE_KEYS = new Set([
  'shift', 'control', 'ctrl', 'alt', 'option', 'meta', 'os', 'command', 'super',
  'dead', 'unidentified', 'process', 'capslock', 'numlock', 'scrolllock',
]);

function normalizeMainKey(token: string): string {
  const lower = token.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase();
  if (/^[a-z]$/.test(lower)) return lower.toUpperCase();
  return token;
}

function splitComboTokens(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed === '+') return ['+'];
  const prepared = trimmed.replace(/\+\+$/, '+Plus');
  return prepared.split('+').map((part) => part.trim()).filter(Boolean).map((part) => (part === 'Plus' ? '+' : part));
}

export function normalizeKeyCombo(combo: string): string {
  const tokens = splitComboTokens(combo);
  if (tokens.length === 0) return '';
  const mods = new Set<(typeof MODIFIER_ORDER)[number]>();
  const keys: string[] = [];
  for (const token of tokens) {
    const mod = MODIFIER_ALIASES[token.toLowerCase()];
    if (mod) mods.add(mod);
    else keys.push(normalizeMainKey(token));
  }
  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, ...keys].join('+');
}

const EVENT_MODIFIER_FLAGS: ReadonlyArray<readonly [keyof KeyComboEventLike, string]> = [
  ['metaKey', 'Mod'],
  ['ctrlKey', 'Ctrl'],
  ['altKey', 'Alt'],
  ['shiftKey', 'Shift'],
];

export function formatKeyComboFromEvent(ev: KeyComboEventLike): string | null {
  if (!ev || typeof ev.key !== 'string' || ev.key.length === 0) return null;
  const rawKey = ev.key === ' ' ? 'Space' : ev.key.trim();
  if (!rawKey || IGNORED_CAPTURE_KEYS.has(rawKey.toLowerCase())) return null;
  const parts = EVENT_MODIFIER_FLAGS.filter(([flag]) => Boolean(ev[flag])).map(([, label]) => label);
  parts.push(normalizeMainKey(rawKey));
  return normalizeKeyCombo(parts.join('+'));
}

function matchesRegistryCombo(entryCombo: string, target: string): boolean {
  const canonical = normalizeKeyCombo(entryCombo);
  if (canonical === target) return true;
  if (!canonical.includes('Mod')) return false;
  return canonical.replace(/\bMod\b/g, 'Ctrl') === target;
}

export function lookupShortcutsByCombo(combo: string): readonly WorkbenchShortcutEntry[] {
  const target = normalizeKeyCombo(combo);
  if (!target) return [];
  return WORKBENCH_SHORTCUT_REGISTRY.filter(
    (entry) => matchesRegistryCombo(entry.combo, target) || Boolean(entry.aliases?.some((a) => matchesRegistryCombo(a, target))),
  );
}

export function filterShortcutsByQuery(query: string): readonly WorkbenchShortcutEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return WORKBENCH_SHORTCUT_REGISTRY;
  const tokens = q.split(/\s+/).filter(Boolean);
  const normalizedCombo = normalizeKeyCombo(query).toLowerCase();
  return WORKBENCH_SHORTCUT_REGISTRY.filter((entry) => {
    const haystack = [
      entry.id.replace(/-/g, ' '), entry.title, entry.description, entry.combo, entry.displayKeys.join(' '),
      entry.category, SHORTCUT_CATEGORY_LABELS[entry.category], ...(entry.aliases ?? []),
    ].join(' ').toLowerCase();
    return tokens.every((tok) => haystack.includes(tok)) || (normalizedCombo.length > 0 && entry.combo.toLowerCase().includes(normalizedCombo));
  });
}
