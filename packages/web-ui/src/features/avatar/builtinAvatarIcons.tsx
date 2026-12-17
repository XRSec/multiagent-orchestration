/**
 * Purpose: Self-contained registry of 24 crisp currentColor SVG vector icons for Partner and Group avatars.
 * Context: Consumed by EntityAvatar, GroupAvatar SVG collage tiles, and AvatarPickerDialog Tab 1.
 * Exports/Usage: Export BuiltinAvatarIcon, renderBuiltinIconPrimitives, BUILTIN_AVATAR_ICON_META, and AVATAR_ICON_CATEGORIES.
 * Prerequisites: React 19, ./avatarValue.ts.
 */
import type { ReactNode } from 'react';
import { i18n } from '../../i18n/index.ts';
import type { BuiltinAvatarIconId } from './avatarValue.ts';

export type AvatarIconCategoryId = 'core' | 'dev' | 'intel' | 'platform';

export interface BuiltinAvatarIconMeta {
  readonly id: BuiltinAvatarIconId;
  readonly label: string;
  readonly category: AvatarIconCategoryId;
}

export const AVATAR_ICON_CATEGORIES: readonly { readonly id: AvatarIconCategoryId; readonly label: string }[] = [
  { id: 'core', get label() { return i18n.t('common:avatar.categories.core'); } },
  { id: 'dev', get label() { return i18n.t('common:avatar.categories.dev'); } },
  { id: 'intel', get label() { return i18n.t('common:avatar.categories.intel'); } },
  { id: 'platform', get label() { return i18n.t('common:avatar.categories.platform'); } },
];

export const BUILTIN_AVATAR_ICON_META: readonly BuiltinAvatarIconMeta[] = [
  { id: 'mbot', get label() { return i18n.t('common:avatar.icons.mbot'); }, category: 'core' },
  { id: 'orchestrator', get label() { return i18n.t('common:avatar.icons.orchestrator'); }, category: 'core' },
  { id: 'dispatch', get label() { return i18n.t('common:avatar.icons.dispatch'); }, category: 'core' },
  { id: 'group', get label() { return i18n.t('common:avatar.icons.group'); }, category: 'core' },
  { id: 'aura', get label() { return i18n.t('common:avatar.icons.aura'); }, category: 'core' },
  { id: 'rocket', get label() { return i18n.t('common:avatar.icons.rocket'); }, category: 'core' },
  { id: 'code', get label() { return i18n.t('common:avatar.icons.code'); }, category: 'dev' },
  { id: 'terminal', get label() { return i18n.t('common:avatar.icons.terminal'); }, category: 'dev' },
  { id: 'server', get label() { return i18n.t('common:avatar.icons.server'); }, category: 'dev' },
  { id: 'tunnel', get label() { return i18n.t('common:avatar.icons.tunnel'); }, category: 'dev' },
  { id: 'shield', get label() { return i18n.t('common:avatar.icons.shield'); }, category: 'dev' },
  { id: 'audit', get label() { return i18n.t('common:avatar.icons.audit'); }, category: 'dev' },
  { id: 'gemini', get label() { return i18n.t('common:avatar.icons.gemini'); }, category: 'intel' },
  { id: 'spark', get label() { return i18n.t('common:avatar.icons.spark'); }, category: 'intel' },
  { id: 'github', get label() { return i18n.t('common:avatar.icons.github'); }, category: 'intel' },
  { id: 'x', get label() { return i18n.t('common:avatar.icons.x'); }, category: 'intel' },
  { id: 'xiaohongshu', get label() { return i18n.t('common:avatar.icons.xiaohongshu'); }, category: 'intel' },
  { id: 'book', get label() { return i18n.t('common:avatar.icons.book'); }, category: 'intel' },
  { id: 'android', get label() { return i18n.t('common:avatar.icons.android'); }, category: 'platform' },
  { id: 'desktop', get label() { return i18n.t('common:avatar.icons.desktop'); }, category: 'platform' },
  { id: 'protocol', get label() { return i18n.t('common:avatar.icons.protocol'); }, category: 'platform' },
  { id: 'bridge', get label() { return i18n.t('common:avatar.icons.bridge'); }, category: 'platform' },
  { id: 'browser', get label() { return i18n.t('common:avatar.icons.browser'); }, category: 'platform' },
  { id: 'mail', get label() { return i18n.t('common:avatar.icons.mail'); }, category: 'platform' },
];

interface IconShapeSpec {
  readonly strokes?: readonly string[];
  readonly fills?: readonly string[];
  readonly circles?: readonly { readonly cx: number; readonly cy: number; readonly r: number; readonly fill?: boolean }[];
  readonly rects?: readonly { readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly rx?: number }[];
}

const ICON_SHAPES: Readonly<Record<BuiltinAvatarIconId, IconShapeSpec>> = {
  mbot: {
    rects: [{ x: 4, y: 6.5, w: 16, h: 12.5, rx: 4 }],
    strokes: ['M12 3.5V6.5', 'M9 15.2H15'],
    circles: [
      { cx: 12, cy: 3, r: 1, fill: true },
      { cx: 9.2, cy: 11.8, r: 1.25, fill: true },
      { cx: 14.8, cy: 11.8, r: 1.25, fill: true },
    ],
  },
  x: {
    fills: ['M4.5 4.2H8.1L12.6 10.4L18 4.2H19.8L13.5 11.5L20 19.8H16.4L11.6 13.3L6 19.8H4.2L10.7 12.2L4.5 4.2ZM7.2 5.6L16.9 18.4H17.9L8.2 5.6H7.2Z'],
  },
  xiaohongshu: {
    rects: [{ x: 4, y: 4.5, w: 16, h: 15, rx: 4 }],
    strokes: ['M8 9.2H16', 'M8 12.8H14', 'M10 16.2H15.5', 'M12 7.5V17'],
  },
  github: {
    strokes: ['M9 19c-4 1.2-4-2-5.5-2.5m11 4.5v-3.5c0-1 .1-1.4-.5-2 2.4-.3 4.8-1.2 4.8-5.3 0-1.2-.4-2.1-1.1-2.9.1-.3.5-1.4-.1-2.9 0 0-.9-.3-3 1.1a10.4 10.4 0 0 0-5.4 0C7.2 4.1 6.3 4.4 6.3 4.4c-.6 1.5-.2 2.6-.1 2.9-.7.8-1.1 1.7-1.1 2.9 0 4.1 2.4 5 4.8 5.3-.5.5-.6 1.1-.5 2V21'],
  },
  gemini: {
    strokes: ['M12 3.5C12.8 8.3 15.7 11.2 20.5 12C15.7 12.8 12.8 15.7 12 20.5C11.2 15.7 8.3 12.8 3.5 12C8.3 11.2 11.2 8.3 12 3.5Z'],
  },
  spark: {
    strokes: ['M13 3L5.5 13.5H11.5L10.5 21L18.5 10.5H12.5L13 3Z'],
  },
  code: {
    strokes: ['M8.5 8L4 12L8.5 16', 'M15.5 8L20 12L15.5 16', 'M13.5 6L10.5 18'],
  },
  terminal: {
    rects: [{ x: 3.5, y: 5, w: 17, h: 14, rx: 3 }],
    strokes: ['M7.5 10L10.5 12.5L7.5 15', 'M12.5 15H16.5'],
  },
  server: {
    rects: [
      { x: 4, y: 4.5, w: 16, h: 6, rx: 2 },
      { x: 4, y: 13.5, w: 16, h: 6, rx: 2 },
    ],
    circles: [
      { cx: 7.5, cy: 7.5, r: 0.9, fill: true },
      { cx: 7.5, cy: 16.5, r: 0.9, fill: true },
    ],
    strokes: ['M11 7.5H16.5', 'M11 16.5H16.5'],
  },
  tunnel: {
    strokes: ['M5 17.5V11.5A7 7 0 0 1 19 11.5V17.5', 'M8.5 17.5V12A3.5 3.5 0 0 1 15.5 12V17.5', 'M3.5 17.5H20.5'],
  },
  android: {
    strokes: ['M6.5 11.5A5.5 5.5 0 0 1 17.5 11.5V17.5A1.5 1.5 0 0 1 16 19H8A1.5 1.5 0 0 1 6.5 17.5V11.5Z', 'M6.5 11.5H17.5', 'M8.5 6.8L6.8 4.2', 'M15.5 6.8L17.2 4.2'],
    circles: [
      { cx: 9.8, cy: 9.2, r: 0.85, fill: true },
      { cx: 14.2, cy: 9.2, r: 0.85, fill: true },
    ],
  },
  desktop: {
    rects: [{ x: 3.5, y: 4.5, w: 17, h: 11.5, rx: 2.2 }],
    strokes: ['M9 19.5H15', 'M12 16V19.5'],
  },
  protocol: {
    strokes: ['M7 7H17', 'M7 17H17', 'M7 7L17 17', 'M17 7L7 17'],
    circles: [
      { cx: 5.5, cy: 7, r: 1.6 },
      { cx: 18.5, cy: 7, r: 1.6 },
      { cx: 5.5, cy: 17, r: 1.6 },
      { cx: 18.5, cy: 17, r: 1.6 },
    ],
  },
  shield: {
    strokes: ['M12 3.5L19 6.5V11.8C19 16.2 15.9 19.4 12 20.8C8.1 19.4 5 16.2 5 11.8V6.5L12 3.5Z', 'M9.2 12.2L11.2 14.2L15 10.2'],
  },
  audit: {
    circles: [{ cx: 10.5, cy: 10.5, r: 5.8 }],
    strokes: ['M15 15L19.8 19.8', 'M8.3 10.5L9.9 12.1L13 9'],
  },
  dispatch: {
    strokes: ['M4.5 12H14.5', 'M10.5 7L15 12L10.5 17', 'M17.5 6V18'],
  },
  orchestrator: {
    circles: [
      { cx: 12, cy: 6, r: 2.2 },
      { cx: 6.2, cy: 17, r: 2.2 },
      { cx: 17.8, cy: 17, r: 2.2 },
    ],
    strokes: ['M10.8 8L7.4 15', 'M13.2 8L16.6 15', 'M8.5 17H15.5'],
  },
  mail: {
    rects: [{ x: 3.5, y: 5.5, w: 17, h: 13, rx: 2.4 }],
    strokes: ['M4.5 7L12 13L19.5 7'],
  },
  browser: {
    circles: [{ cx: 12, cy: 12, r: 8.2 }],
    strokes: ['M4 12H20', 'M12 3.8C14.6 6.4 14.6 17.6 12 20.2', 'M12 3.8C9.4 6.4 9.4 17.6 12 20.2'],
  },
  bridge: {
    strokes: ['M3.5 15.5H20.5', 'M5.5 15.5C6.8 10.2 10 8.5 12 8.5C14 8.5 17.2 10.2 18.5 15.5', 'M8.5 15.5V12.5', 'M15.5 15.5V12.5'],
  },
  aura: {
    circles: [{ cx: 12, cy: 12, r: 3.4 }],
    strokes: ['M12 3.5V6', 'M12 18V20.5', 'M3.5 12H6', 'M18 12H20.5', 'M6 6L7.8 7.8', 'M16.2 16.2L18 18', 'M18 6L16.2 7.8', 'M7.8 16.2L6 18'],
  },
  book: {
    strokes: ['M4.5 5.5H10.5A2 2 0 0 1 12 7.5V19A1.5 1.5 0 0 0 10.5 17.5H4.5V5.5Z', 'M19.5 5.5H13.5A2 2 0 0 0 12 7.5V19A1.5 1.5 0 0 1 13.5 17.5H19.5V5.5Z'],
  },
  rocket: {
    strokes: ['M14.5 4.2C17.5 4.2 19.8 6.5 19.8 9.5C19.8 13.5 15.5 17.2 11 18.5L5.5 13C6.8 8.5 10.5 4.2 14.5 4.2Z', 'M5.5 16.5L3.8 20.2L7.5 18.5'],
    circles: [{ cx: 14.2, cy: 9.8, r: 1.35 }],
  },
  group: {
    circles: [
      { cx: 9.2, cy: 8.8, r: 2.6 },
      { cx: 15.8, cy: 9.6, r: 2.1 },
    ],
    strokes: ['M4.5 18.2C4.5 15.3 6.6 13.6 9.2 13.6C11.8 13.6 13.9 15.3 13.9 18.2', 'M14.2 14.2C16.6 14.2 18.8 15.5 19.4 18'],
  },
};

export function renderBuiltinIconPrimitives(iconId: BuiltinAvatarIconId): ReactNode {
  const spec = ICON_SHAPES[iconId] ?? ICON_SHAPES.mbot;
  return (
    <>
      {spec.rects?.map((r, i) => (
        <rect
          key={`r-${i}`}
          x={r.x}
          y={r.y}
          width={r.w}
          height={r.h}
          rx={r.rx ?? 2}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {spec.strokes?.map((d, i) => (
        <path
          key={`s-${i}`}
          d={d}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {spec.circles?.map((c, i) => (
        <circle
          key={`c-${i}`}
          cx={c.cx}
          cy={c.cy}
          r={c.r}
          fill={c.fill ? 'currentColor' : 'none'}
          stroke={c.fill ? 'none' : 'currentColor'}
          strokeWidth={c.fill ? undefined : '1.85'}
        />
      ))}
      {spec.fills?.map((d, i) => (
        <path key={`f-${i}`} d={d} fill="currentColor" />
      ))}
    </>
  );
}

export function BuiltinAvatarIcon({
  iconId,
  size = 16,
  className,
}: {
  readonly iconId: BuiltinAvatarIconId;
  readonly size?: number;
  readonly className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {renderBuiltinIconPrimitives(iconId)}
    </svg>
  );
}
