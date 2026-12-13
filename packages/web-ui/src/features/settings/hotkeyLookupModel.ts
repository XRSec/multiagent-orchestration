/**
 * Purpose: Workbench keyboard shortcut registry, key-combo normalizer, event formatter, and lookup helpers.
 * Context: Powers the interactive HotkeyLookupDialog (Orca #65100) for pressing any key combination or searching actions.
 * Exports/Usage: Export WORKBENCH_SHORTCUT_REGISTRY, normalizeKeyCombo, formatKeyComboFromEvent, lookupShortcutsByCombo, filterShortcutsByQuery.
 * Prerequisites: Pure TypeScript (erasableSyntaxOnly: true, zero DOM dependency).
 */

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

export const SHORTCUT_CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  navigation: '导航',
  chat: '对话',
  workspace: '工作区',
  settings: '设置',
};

export const WORKBENCH_SHORTCUT_REGISTRY: readonly WorkbenchShortcutEntry[] = [
  { id: 'command-palette', combo: 'Mod+K', displayKeys: ['⌘/Ctrl', 'K'], title: '命令面板 / 全局搜索', description: 'Command palette and quick search across conversations, partners, and messages', category: 'navigation' },
  { id: 'open-settings', combo: 'Mod+,', displayKeys: ['⌘/Ctrl', ','], title: '打开 / 关闭设置中心', description: 'Open or close workbench settings view', category: 'settings' },
  { id: 'focus-cycle-next', combo: 'F6', displayKeys: ['F6'], title: '焦点顺时针切换区域', description: 'Focus cycle forward across sidebar, chat composer, and right inspector', category: 'navigation' },
  { id: 'focus-cycle-prev', combo: 'Shift+F6', displayKeys: ['Shift', 'F6'], title: '焦点逆时针切换区域', description: 'Focus cycle backward across workbench landmark regions', category: 'navigation' },
  { id: 'send-message', combo: 'Mod+Enter', displayKeys: ['⌘/Ctrl', 'Enter'], title: '发送 / 强制发送消息', description: 'Send prompt immediately or force-send queued composer message', category: 'chat', aliases: ['Enter'] },
  { id: 'insert-newline', combo: 'Shift+Enter', displayKeys: ['Shift', 'Enter'], title: '输入框换行', description: 'Insert a newline in the message composer without sending', category: 'chat' },
  { id: 'escape-close', combo: 'Esc', displayKeys: ['Esc'], title: '关闭弹窗 / 取消 / 退出设置', description: 'Close active dialog, cancel inline action, or exit settings', category: 'navigation' },
  { id: 'new-group', combo: 'Mod+Shift+N', displayKeys: ['⌘/Ctrl', 'Shift', 'N'], title: '新建群聊 / 协作会话', description: 'Create a new multi-partner collaboration group', category: 'chat' },
  { id: 'new-conversation', combo: 'Mod+N', displayKeys: ['⌘/Ctrl', 'N'], title: '新建对话', description: 'Open new collaboration home view', category: 'chat', aliases: ['Mod+Shift+O'] },
  { id: 'toggle-sidebar', combo: 'Mod+\\', displayKeys: ['⌘/Ctrl', '\\'], title: '展开 / 收起左侧栏', description: 'Toggle left sidebar collapsed or pinned peek state', category: 'workspace' },
  { id: 'attention-inbox', combo: 'Mod+Shift+.', displayKeys: ['⌘/Ctrl', 'Shift', '.'], title: '打开待处理提醒箱', description: 'Open attention inbox for approvals and stalled tasks', category: 'navigation' },
  { id: 'toggle-terminal', combo: 'Ctrl+`', displayKeys: ['Ctrl', '`'], title: '切换终端抽屉', description: 'Toggle embedded workspace terminal panel', category: 'workspace' },
  { id: 'archive-conversation', combo: 'Mod+E', displayKeys: ['⌘/Ctrl', 'E'], title: '归档 / 取消归档会话', description: 'Archive or restore the active conversation', category: 'workspace' },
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

export function formatKeyComboFromEvent(ev: KeyComboEventLike): string | null {
  if (!ev || typeof ev.key !== 'string' || ev.key.length === 0) return null;
  const rawKey = ev.key === ' ' ? 'Space' : ev.key.trim();
  if (!rawKey || IGNORED_CAPTURE_KEYS.has(rawKey.toLowerCase())) return null;
  const parts: string[] = [];
  if (ev.metaKey) parts.push('Mod');
  if (ev.ctrlKey) parts.push('Ctrl');
  if (ev.altKey) parts.push('Alt');
  if (ev.shiftKey) parts.push('Shift');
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
      entry.title, entry.description, entry.combo, entry.displayKeys.join(' '),
      entry.category, SHORTCUT_CATEGORY_LABELS[entry.category], ...(entry.aliases ?? []),
    ].join(' ').toLowerCase();
    return tokens.every((tok) => haystack.includes(tok)) || (normalizedCombo.length > 0 && entry.combo.toLowerCase().includes(normalizedCombo));
  });
}
