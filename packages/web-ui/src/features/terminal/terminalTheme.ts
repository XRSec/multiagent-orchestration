/**
 * Purpose: Resolves @xterm/xterm ITheme colors and concrete Canvas/WebGL fontFamily from CSS tokens.
 * Context: Used by RightSidebarTerminalTab and xtermPool to keep terminal canvas/ANSI palette and fonts crisp.
 * Exports/Usage: Export resolveTerminalXtermTheme, resolveTerminalFontFamily, collectTerminalRepoOptions, formatTerminalRepoLabel.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), @xterm/xterm types.
 */
import type { ITheme } from '@xterm/xterm';

const TERMINAL_FALLBACK_FONTS: readonly string[] = [
  "'SF Mono'",
  'Menlo',
  'Monaco',
  'Consolas',
  "'Liberation Mono'",
  "'PingFang SC'",
  "'Hiragino Sans GB'",
  "'Microsoft YaHei'",
];

function getDocumentComputedStyle(): CSSStyleDeclaration | null {
  return typeof window !== 'undefined' && typeof document !== 'undefined'
    ? window.getComputedStyle(document.documentElement)
    : null;
}

function readCssVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const val = style?.getPropertyValue(name)?.trim();
  return val || fallback;
}

function normalizeFontKey(token: string): string {
  return token.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
}

export function resolveTerminalFontFamily(rawFontVar?: string): string {
  const raw = rawFontVar !== undefined ? rawFontVar : (getDocumentComputedStyle()?.getPropertyValue('--font-mono') ?? '');
  const stripped = raw.replace(/var\([^)]*\)/gi, '');
  const seen = new Set<string>(['monospace']);
  const resolved: string[] = [];
  for (const part of [...stripped.split(','), ...TERMINAL_FALLBACK_FONTS]) {
    const token = part.trim();
    const key = normalizeFontKey(token);
    if (!token || /var\s*\(|[()]/i.test(token) || seen.has(key)) continue;
    seen.add(key);
    resolved.push(token);
  }
  resolved.push('monospace');
  return resolved.join(', ');
}

export function resolveTerminalXtermTheme(): ITheme {
  const style = getDocumentComputedStyle();
  return {
    background: readCssVar(style, '--terminal-bg', '#16171a'),
    foreground: readCssVar(style, '--terminal-fg', '#ecece6'),
    cursor: readCssVar(style, '--terminal-cursor', '#f3f3ee'),
    cursorAccent: readCssVar(style, '--terminal-cursor-accent', '#16171a'),
    selectionBackground: readCssVar(style, '--terminal-selection', 'rgba(96, 165, 250, 0.34)'),
    black: '#18181b',
    red: readCssVar(style, '--terminal-ansi-red', '#f87171'),
    green: readCssVar(style, '--terminal-ansi-green', '#4ade80'),
    yellow: readCssVar(style, '--terminal-ansi-yellow', '#facc15'),
    blue: readCssVar(style, '--terminal-ansi-blue', '#60a5fa'),
    magenta: readCssVar(style, '--terminal-ansi-magenta', '#c084fc'),
    cyan: readCssVar(style, '--terminal-ansi-cyan', '#2dd4bf'),
    white: '#e4e4e7',
    brightBlack: readCssVar(style, '--terminal-ansi-bright-black', '#71717a'),
    brightRed: '#fca5a5',
    brightGreen: '#86efac',
    brightYellow: '#fde047',
    brightBlue: '#93c5fd',
    brightMagenta: '#d8b4fe',
    brightCyan: '#5eead4',
    brightWhite: '#fafafa',
  };
}

export function collectTerminalRepoOptions(cwd: string, extraDirs?: readonly string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const raw of [...(extraDirs ?? []), cwd]) {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ordered.push(trimmed);
  }
  return ordered;
}

export function formatTerminalRepoLabel(dirPath: string): string {
  const parts = dirPath.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : (parts[0] ?? dirPath);
}
