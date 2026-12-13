/**
 * Purpose: 4-in-1 ProjectAvatar renderer (Lucide symbol, Emoji, 1-2 char monogram, mbot-media:// image) and compact 4-tab icon picker.
 * Context: Used in Sidebar ProjectGroupHeaderRow, ProjectEditorDialog, and ProjectDeleteDialog across sm/md/lg/xs sizes.
 * Exports/Usage: Export ProjectAvatar, ProjectAvatarProps, ProjectAvatarSize, ProjectIconPickerPanel, and ProjectIconTab.
 * Prerequisites: React 19, lucide-react, ../../api/mediaClient.ts, ../../components/ui/index.ts, ../avatar/mediaAvatarCache.ts, ./projectIconModel.ts.
 */
import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import {
  BookOpen, Bot, Box, Braces, Check, Code2, Compass, Cpu, Database,
  Flame, Folder, GitBranch, Globe, Layers, Package, Rocket, Shield,
  Sparkles, Terminal, Upload, Wrench, Zap, type LucideIcon,
} from 'lucide-react';
import { listMediaImages, uploadMediaImage } from '../../api/mediaClient.ts';
import { Button, Input, SegmentedControl } from '../../components/ui/index.ts';
import type { ManagedMediaImageRecord } from '../../types/index.ts';
import { useResolvedMediaUrl } from '../avatar/mediaAvatarCache.ts';
import {
  CURATED_PROJECT_EMOJIS, PROJECT_ICON_COLORS, PROJECT_ICON_COLOR_LABELS,
  PROJECT_ICON_SYMBOLS, computeProjectMonogram, formatEmojiIcon, formatSymbolIcon,
  formatTextIcon, hashProjectColor, isProjectIconColor, parseProjectIcon,
  resolveProjectColorStyle, type ProjectIconColor, type ProjectIconSymbolName,
} from './projectIconModel.ts';
import './projects.css';

export type ProjectAvatarSize = 'xs' | 'sm' | 'md' | 'lg';
export type ProjectIconTab = 'symbol' | 'emoji' | 'text' | 'media';

export interface ProjectAvatarProps {
  readonly icon?: string | null;
  readonly name: string;
  readonly seed?: string;
  readonly size?: ProjectAvatarSize;
  readonly className?: string;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly onClick?: () => void;
}

const SYMBOL_MAP: Readonly<Record<ProjectIconSymbolName, LucideIcon>> = {
  Folder, Code2, Terminal, Rocket, Cpu, Database, Globe, Layers, Package, Braces,
  GitBranch, Bot, Sparkles, Compass, Shield, Wrench, BookOpen, Flame, Zap, Box,
};

const ICON_PX_BY_SIZE: Readonly<Record<ProjectAvatarSize, number>> = {
  xs: 11, sm: 13, md: 16, lg: 22,
};

function MediaProjectImage({
  uri, fallbackText, altLabel,
}: { readonly uri: string; readonly fallbackText: string; readonly altLabel: string }) {
  const { src, error } = useResolvedMediaUrl(uri);
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [uri, src]);

  if (!src || error || failed) {
    return <span className="mbot-project-avatar__text">{fallbackText}</span>;
  }
  return (
    <img
      src={src} alt={altLabel} className="mbot-project-avatar__img"
      decoding="async" onError={() => setFailed(true)}
    />
  );
}

function renderAvatarBody(
  parsed: ReturnType<typeof parseProjectIcon>,
  size: ProjectAvatarSize,
  name: string,
  seed?: string,
): ReactNode {
  if (parsed.kind === 'symbol') {
    const IconComp = SYMBOL_MAP[parsed.symbolName] ?? Folder;
    return <IconComp size={ICON_PX_BY_SIZE[size]} strokeWidth={2} aria-hidden="true" />;
  }
  if (parsed.kind === 'emoji') {
    return <span className="mbot-project-avatar__emoji">{parsed.emoji}</span>;
  }
  if (parsed.kind === 'media') {
    return <MediaProjectImage uri={parsed.uri} fallbackText={computeProjectMonogram(name, seed)} altLabel={name} />;
  }
  return <span className="mbot-project-avatar__text">{parsed.text}</span>;
}

export function ProjectAvatar({
  icon, name, seed, size = 'md', className, title, ariaLabel, onClick,
}: ProjectAvatarProps) {
  const parsed = parseProjectIcon(icon, name, seed);
  const colorStyle = parsed.kind === 'symbol' || parsed.kind === 'text'
    ? resolveProjectColorStyle(parsed.color)
    : undefined;
  const classes = [
    'mbot-project-avatar',
    `mbot-project-avatar--${size}`,
    parsed.kind === 'emoji' ? 'mbot-project-avatar--emoji' : '',
    onClick ? 'mbot-project-avatar--interactive' : '',
    className ?? '',
  ].filter(Boolean).join(' ');
  const content = renderAvatarBody(parsed, size, name, seed);

  if (onClick) {
    return (
      <button
        type="button" className={classes} style={colorStyle}
        title={title ?? '点击更换项目图标'} aria-label={ariaLabel ?? `更换 ${name || '项目'} 图标`}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }
  return (
    <span className={classes} style={colorStyle} title={title} aria-hidden="true">
      {content}
    </span>
  );
}

function ColorSwatchStrip({
  selected, onSelect,
}: { readonly selected: ProjectIconColor; readonly onSelect: (c: ProjectIconColor) => void }) {
  return (
    <div className="mbot-project-picker__swatches" role="radiogroup" aria-label="选择图标配色">
      {PROJECT_ICON_COLORS.map((c) => {
        const active = selected === c;
        return (
          <button
            key={c} type="button" role="radio" aria-checked={active}
            aria-label={PROJECT_ICON_COLOR_LABELS[c]} title={PROJECT_ICON_COLOR_LABELS[c]}
            className={`mbot-project-picker__swatch${active ? ' mbot-project-picker__swatch--active' : ''}`}
            style={resolveProjectColorStyle(c)}
            onClick={() => onSelect(c)}
          >
            {active ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : null}
          </button>
        );
      })}
    </div>
  );
}

function SymbolPickerTab({
  parsed, fallbackColor, onChangeIcon,
}: {
  readonly parsed: ReturnType<typeof parseProjectIcon>;
  readonly fallbackColor: ProjectIconColor;
  readonly onChangeIcon: (next: string | null) => void;
}) {
  const activeColor: ProjectIconColor = parsed.kind === 'symbol' && isProjectIconColor(parsed.color)
    ? parsed.color : fallbackColor;
  const activeSymbol: ProjectIconSymbolName = parsed.kind === 'symbol' ? parsed.symbolName : 'Folder';

  return (
    <div className="mbot-project-picker__panel" data-testid="project-icon-tab-symbol">
      <ColorSwatchStrip selected={activeColor} onSelect={(c) => onChangeIcon(formatSymbolIcon(activeSymbol, c))} />
      <div className="mbot-project-picker__symbol-grid">
        {PROJECT_ICON_SYMBOLS.map((sym) => {
          const IconComp = SYMBOL_MAP[sym];
          const active = parsed.kind === 'symbol' && parsed.symbolName === sym;
          return (
            <button
              key={sym} type="button" title={sym} aria-label={`图标 ${sym}`}
              className={`mbot-project-picker__cell${active ? ' mbot-project-picker__cell--active' : ''}`}
              onClick={() => onChangeIcon(formatSymbolIcon(sym, activeColor))}
            >
              <IconComp size={15} aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function EmojiPickerTab({
  currentEmoji, onChangeIcon,
}: { readonly currentEmoji: string; readonly onChangeIcon: (next: string | null) => void }) {
  const [draft, setDraft] = useState(currentEmoji);
  return (
    <div className="mbot-project-picker__panel" data-testid="project-icon-tab-emoji">
      <div className="mbot-project-picker__emoji-grid">
        {CURATED_PROJECT_EMOJIS.map((em) => (
          <button
            key={em} type="button"
            className={`mbot-project-picker__cell${currentEmoji === em ? ' mbot-project-picker__cell--active' : ''}`}
            onClick={() => { setDraft(em); onChangeIcon(formatEmojiIcon(em)); }}
          >
            {em}
          </button>
        ))}
      </div>
      <div className="mbot-project-picker__inline-row">
        <Input
          size="sm" value={draft} placeholder="输入任意 Emoji" aria-label="自定义 Emoji"
          onChange={(e) => setDraft(e.target.value)}
        />
        <Button
          variant="secondary" size="sm" disabled={!draft.trim()}
          onClick={() => onChangeIcon(formatEmojiIcon(draft))}
        >
          应用
        </Button>
      </div>
    </div>
  );
}

function TextMonogramTab({
  parsed, projectName, fallbackColor, onChangeIcon,
}: {
  readonly parsed: ReturnType<typeof parseProjectIcon>;
  readonly projectName: string;
  readonly fallbackColor: ProjectIconColor;
  readonly onChangeIcon: (next: string | null) => void;
}) {
  const activeColor: ProjectIconColor = parsed.kind === 'text' && isProjectIconColor(parsed.color)
    ? parsed.color : fallbackColor;
  const activeText = parsed.kind === 'text' ? parsed.text : computeProjectMonogram(projectName);

  return (
    <div className="mbot-project-picker__panel" data-testid="project-icon-tab-text">
      <ColorSwatchStrip selected={activeColor} onSelect={(c) => onChangeIcon(formatTextIcon(activeText, c))} />
      <div className="mbot-project-picker__inline-row">
        <Input
          size="sm" value={activeText} maxLength={4} placeholder="1-2 个字符" aria-label="字母缩写"
          onChange={(e) => onChangeIcon(formatTextIcon(e.target.value, activeColor))}
        />
        <Button variant="ghost" size="sm" onClick={() => onChangeIcon(null)}>恢复默认</Button>
      </div>
    </div>
  );
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function useMediaPickerState(baseUrl?: string, onChangeIcon?: (next: string | null) => void) {
  const [images, setImages] = useState<readonly ManagedMediaImageRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listMediaImages({ baseUrl }).then((list) => {
      if (!cancelled) setImages(list);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [baseUrl]);

  const uploadFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setBusy(true);
    setErr(null);
    try {
      const dataBase64 = await readFileAsBase64(file);
      const res = await uploadMediaImage({ dataBase64, label: file.name }, { baseUrl });
      setImages((prev) => [res.image, ...prev.filter((i) => i.hash !== res.image.hash)]);
      onChangeIcon?.(res.image.url);
    } catch (error) {
      setErr(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return { images, busy, err, uploadFile };
}

function MediaPickerTab({
  currentUri, baseUrl, onChangeIcon,
}: { readonly currentUri: string; readonly baseUrl?: string; readonly onChangeIcon: (next: string | null) => void }) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const { images, busy, err, uploadFile } = useMediaPickerState(baseUrl, onChangeIcon);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    e.target.value = '';
    void uploadFile(file);
  };

  return (
    <div className="mbot-project-picker__panel" data-testid="project-icon-tab-media">
      <div className="mbot-project-picker__inline-row">
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={handleFileChange} />
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => fileRef.current?.click()}>
          <Upload size={13} aria-hidden="true" />
          <span>{busy ? '上传中…' : '上传图片'}</span>
        </Button>
        {err ? <span className="mbot-project-picker__error">{err}</span> : null}
      </div>
      {images.length > 0 ? (
        <div className="mbot-project-picker__media-grid">
          {images.slice(0, 12).map((img) => (
            <button
              key={img.hash} type="button"
              className={`mbot-project-picker__media-btn${currentUri === img.url ? ' mbot-project-picker__cell--active' : ''}`}
              onClick={() => onChangeIcon(img.url)}
            >
              <ProjectAvatar icon={img.url} name={img.label || img.hash.slice(0, 4)} size="sm" />
            </button>
          ))}
        </div>
      ) : (
        <p className="mbot-project-picker__hint">支持 PNG / JPG / WebP，或点击上方上传。</p>
      )}
    </div>
  );
}

const PICKER_TABS: ReadonlyArray<{ value: ProjectIconTab; label: string }> = [
  { value: 'symbol', label: '图标' },
  { value: 'emoji', label: 'Emoji' },
  { value: 'text', label: '字母' },
  { value: 'media', label: '图片' },
];

export function resolveInitialProjectIconTab(icon?: string | null): ProjectIconTab {
  const parsed = parseProjectIcon(icon, 'P');
  if (parsed.kind === 'symbol') return 'symbol';
  if (parsed.kind === 'emoji') return 'emoji';
  if (parsed.kind === 'media') return 'media';
  return 'text';
}

export function ProjectIconPickerPanel({
  icon, projectName, seed, baseUrl, onChangeIcon,
}: {
  readonly icon: string | null;
  readonly projectName: string;
  readonly seed?: string;
  readonly baseUrl?: string;
  readonly onChangeIcon: (next: string | null) => void;
}) {
  const [tab, setTab] = useState<ProjectIconTab>(() => resolveInitialProjectIconTab(icon));
  const parsed = parseProjectIcon(icon, projectName, seed);
  const fallbackColor = hashProjectColor(seed || projectName || 'project');

  return (
    <div className="mbot-project-picker" data-testid="project-icon-picker">
      <SegmentedControl options={PICKER_TABS} value={tab} onChange={setTab} size="xs" fullWidth ariaLabel="项目图标类型" />
      {tab === 'symbol' ? <SymbolPickerTab parsed={parsed} fallbackColor={fallbackColor} onChangeIcon={onChangeIcon} /> : null}
      {tab === 'emoji' ? <EmojiPickerTab currentEmoji={parsed.kind === 'emoji' ? parsed.emoji : ''} onChangeIcon={onChangeIcon} /> : null}
      {tab === 'text' ? <TextMonogramTab parsed={parsed} projectName={projectName} fallbackColor={fallbackColor} onChangeIcon={onChangeIcon} /> : null}
      {tab === 'media' ? <MediaPickerTab currentUri={parsed.kind === 'media' ? parsed.uri : ''} baseUrl={baseUrl} onChangeIcon={onChangeIcon} /> : null}
    </div>
  );
}
