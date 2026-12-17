/**
 * Purpose: Unified four-tier EntityAvatar component rendering managed mbot-media blobs, built-in vector icons, single-grapheme Emoji, or uppercase initial.
 * Context: Shared across Partners, Sidebar, ConversationHeader, MessageBubble, and AvatarPickerDialog; never leaks raw mbot:// sentinels.
 * Exports/Usage: Export EntityAvatar, EntityAvatarProps, and AvatarSize from './EntityAvatar.tsx'.
 * Prerequisites: React 19, ./avatarValue.ts, ./builtinAvatarIcons.tsx, ./mediaAvatarCache.ts, ./avatar.css.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n/index.ts';
import {
  formatAvatarInitial,
  getAvatarHueStyle,
  parseAvatarValue,
  resolveAvatarHue,
} from './avatarValue.ts';
import { BuiltinAvatarIcon } from './builtinAvatarIcons.tsx';
import { useResolvedMediaUrl } from './mediaAvatarCache.ts';
import './avatar.css';

export type AvatarSize = 'xs' | 'sm' | 'md' | 'strip' | 'lg' | 'xl';

export interface EntityAvatarProps {
  readonly id: string;
  readonly name: string;
  readonly avatar?: string | null;
  readonly avatarColor?: string | null;
  readonly fallbackPartnerId?: string | null;
  readonly size?: AvatarSize;
  readonly className?: string;
  readonly title?: string;
  readonly onClick?: () => void;
}

const ICON_PX_BY_SIZE: Readonly<Record<AvatarSize, number>> = {
  xs: 12,
  sm: 15,
  md: 18,
  strip: 20,
  lg: 24,
  xl: 30,
};

function MediaAvatarContent({
  uri,
  fallbackInitial,
  altLabel,
}: {
  readonly uri: string;
  readonly fallbackInitial: string;
  readonly altLabel: string;
}) {
  const { src, error } = useResolvedMediaUrl(uri);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [uri, src]);

  if (!src || error || imgFailed) {
    return <span className="mbot-entity-avatar__initial">{fallbackInitial}</span>;
  }
  return (
    <img
      src={src}
      alt={altLabel}
      className="mbot-entity-avatar__img"
      decoding="async"
      onError={() => setImgFailed(true)}
    />
  );
}

function renderTierContent(
  parsed: ReturnType<typeof parseAvatarValue>,
  size: AvatarSize,
  fallbackInitial: string,
  name: string,
): ReactNode {
  switch (parsed.kind) {
    case 'media':
      return <MediaAvatarContent uri={parsed.uri} fallbackInitial={fallbackInitial} altLabel={name || fallbackInitial} />;
    case 'icon':
      return <BuiltinAvatarIcon iconId={parsed.iconId} size={ICON_PX_BY_SIZE[size]} />;
    case 'emoji':
      return <span className="mbot-entity-avatar__emoji">{parsed.emoji}</span>;
    case 'initial':
      return <span className="mbot-entity-avatar__initial">{fallbackInitial}</span>;
  }
}

export function EntityAvatar({
  id,
  name,
  avatar,
  avatarColor,
  fallbackPartnerId,
  size = 'md',
  className,
  title,
  onClick,
}: EntityAvatarProps) {
  const { t } = useTranslation('common');
  const parsed = parseAvatarValue(avatar, fallbackPartnerId ?? id);
  const hue = resolveAvatarHue(id || name, avatarColor);
  const hueStyle = getAvatarHueStyle(hue);
  const fallbackInitial = formatAvatarInitial(name || id);
  const content = renderTierContent(parsed, size, fallbackInitial, name);

  const classes = [
    'mbot-entity-avatar',
    `mbot-entity-avatar--${size}`,
    onClick ? 'mbot-entity-avatar--interactive' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        style={hueStyle}
        title={title}
        aria-label={title ?? t('avatar.changeAvatarAria', { name: name || id })}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }

  return (
    <span className={classes} style={hueStyle} title={title} aria-hidden="true">
      {content}
    </span>
  );
}
