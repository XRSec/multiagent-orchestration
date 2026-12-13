/**
 * Purpose: GroupAvatar component rendering custom group avatar via EntityAvatar or Cindy-style SVG luminance-mask cutout collage.
 * Context: Supports 0-5+ group members with true transparent SVG mask cutouts for 2, 3, and 4-5 member circular clusters.
 * Exports/Usage: Export GroupAvatar, GroupAvatarProps, and pickGroupCollageMembers from './GroupAvatar.tsx'.
 * Prerequisites: React 19, ../../types/index.ts, ../sidebar/sidebarSelectors.ts, ./avatarValue.ts, ./builtinAvatarIcons.tsx, ./EntityAvatar.tsx, ./mediaAvatarCache.ts.
 */
import { useId } from 'react';
import type { ConversationRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import {
  formatAvatarInitial,
  parseAvatarValue,
  resolveAvatarHue,
  type AvatarHue,
} from './avatarValue.ts';
import { BuiltinAvatarIcon, renderBuiltinIconPrimitives } from './builtinAvatarIcons.tsx';
import { EntityAvatar, type AvatarSize } from './EntityAvatar.tsx';
import { useResolvedMediaUrl } from './mediaAvatarCache.ts';
import './avatar.css';

export interface GroupAvatarProps {
  readonly conversation: Pick<ConversationRecord, 'id' | 'title' | 'members' | 'meta'>;
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly size?: AvatarSize;
  readonly className?: string;
}

interface CollageSlot {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly cutCx?: number;
  readonly cutCy?: number;
  readonly cutR?: number;
}

const SLOTS_2: readonly CollageSlot[] = [
  { cx: 34, cy: 34, r: 28, cutCx: 66, cutCy: 66, cutR: 32 },
  { cx: 66, cy: 66, r: 28 },
];

const SLOTS_3: readonly CollageSlot[] = [
  { cx: 50, cy: 29, r: 24, cutCx: 29, cutCy: 67, cutR: 27 },
  { cx: 29, cy: 67, r: 24, cutCx: 71, cutCy: 67, cutR: 27 },
  { cx: 71, cy: 67, r: 24 },
];

const SLOTS_4: readonly CollageSlot[] = [
  { cx: 31, cy: 31, r: 22, cutCx: 69, cutCy: 31, cutR: 25 },
  { cx: 69, cy: 31, r: 22, cutCx: 69, cutCy: 69, cutR: 25 },
  { cx: 31, cy: 69, r: 22, cutCx: 31, cutCy: 31, cutR: 25 },
  { cx: 69, cy: 69, r: 22 },
];

const SLOTS_5: readonly CollageSlot[] = [
  { cx: 50, cy: 22, r: 19, cutCx: 76, cutCy: 41, cutR: 22 },
  { cx: 76, cy: 41, r: 19, cutCx: 66, cutCy: 74, cutR: 22 },
  { cx: 66, cy: 74, r: 19, cutCx: 34, cutCy: 74, cutR: 22 },
  { cx: 34, cy: 74, r: 19, cutCx: 24, cutCy: 41, cutR: 22 },
  { cx: 24, cy: 41, r: 19 },
];

export function pickGroupCollageMembers(
  conversation: Pick<ConversationRecord, 'members'>,
  partners: readonly RegisteredPartnerRecord[],
): Array<{ readonly partnerId: string; readonly name: string; readonly avatar?: string | null; readonly avatarColor?: AvatarHue | null }> {
  const ordered = [...conversation.members].sort((a, b) => {
    if (a.role !== b.role) return a.role === 'lead' ? -1 : 1;
    return a.position - b.position;
  });
  return ordered.slice(0, 5).map((m) => {
    const partner = partners.find((p) => p.partnerId === m.partnerId);
    return {
      partnerId: m.partnerId,
      name: getPartnerDisplayName(m.partnerId, partners),
      avatar: partner?.avatar,
      avatarColor: partner?.avatarColor,
    };
  });
}

function resolveCollageSlots(count: number): readonly CollageSlot[] {
  if (count <= 2) return SLOTS_2;
  if (count === 3) return SLOTS_3;
  if (count === 4) return SLOTS_4;
  return SLOTS_5;
}

function SvgMemberTileContent({ member, slot, clipId }: {
  readonly member: { readonly partnerId: string; readonly name: string; readonly avatar?: string | null; readonly avatarColor?: AvatarHue | null };
  readonly slot: CollageSlot;
  readonly clipId: string;
}) {
  const parsed = parseAvatarValue(member.avatar, member.partnerId);
  const hue = resolveAvatarHue(member.partnerId || member.name, member.avatarColor);
  const { src } = useResolvedMediaUrl(parsed.kind === 'media' ? parsed.uri : null);
  const bgFill = `var(--mbot-avatar-${hue}-bg)`;
  const fgFill = `var(--mbot-avatar-${hue}-fg)`;
  const iconScale = (slot.r * 1.15) / 24;
  const iconOffset = 12 * iconScale;
  return (
    <>
      <circle cx={slot.cx} cy={slot.cy} r={slot.r} fill={bgFill} />
      {parsed.kind === 'media' && src ? (
        <image href={src} x={slot.cx - slot.r} y={slot.cy - slot.r} width={slot.r * 2} height={slot.r * 2} preserveAspectRatio="xMidYMid slice" clipPath={`url(#${clipId})`} />
      ) : parsed.kind === 'icon' ? (
        <g transform={`translate(${slot.cx - iconOffset}, ${slot.cy - iconOffset}) scale(${iconScale})`} style={{ color: fgFill }}>
          {renderBuiltinIconPrimitives(parsed.iconId)}
        </g>
      ) : (
        <text x={slot.cx} y={slot.cy} fill={fgFill} textAnchor="middle" dominantBaseline="central" fontSize={Math.round(slot.r * 0.92)} fontWeight={600}>
          {parsed.kind === 'emoji' ? parsed.emoji : formatAvatarInitial(member.name || member.partnerId)}
        </text>
      )}
    </>
  );
}

function GroupAvatarCollageSvg({
  members,
  rawId,
  size,
  className,
}: {
  readonly members: ReturnType<typeof pickGroupCollageMembers>;
  readonly rawId: string;
  readonly size: AvatarSize;
  readonly className?: string;
}) {
  const slots = resolveCollageSlots(members.length);
  return (
    <span
      className={`mbot-group-avatar-collage mbot-group-avatar-collage--${size}${className ? ` ${className}` : ''}`}
      data-testid="group-avatar-collage"
      data-member-count={members.length}
      aria-hidden="true"
    >
      <svg viewBox="0 0 100 100" className="mbot-group-avatar-collage__svg">
        <defs>
          {slots.map((slot, idx) => (
            <clipPath key={`clip-${idx}`} id={`mbot-ga-clip-${rawId}-${idx}`}>
              <circle cx={slot.cx} cy={slot.cy} r={slot.r} />
            </clipPath>
          ))}
          {slots.map((slot, idx) =>
            slot.cutR ? (
              <mask key={`mask-${idx}`} id={`mbot-ga-mask-${rawId}-${idx}`} maskUnits="userSpaceOnUse">
                <rect x="0" y="0" width="100" height="100" fill="#ffffff" />
                <circle cx={slot.cutCx} cy={slot.cutCy} r={slot.cutR} fill="#000000" />
              </mask>
            ) : null,
          )}
        </defs>
        {members.map((member, idx) => {
          const slot = slots[idx];
          const maskAttr = slot.cutR ? `url(#mbot-ga-mask-${rawId}-${idx})` : undefined;
          return (
            <g key={member.partnerId} mask={maskAttr}>
              <SvgMemberTileContent member={member} slot={slot} clipId={`mbot-ga-clip-${rawId}-${idx}`} />
            </g>
          );
        })}
      </svg>
    </span>
  );
}

export function GroupAvatar({ conversation, partners, size = 'md', className }: GroupAvatarProps) {
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const customAvatar = typeof conversation.meta?.avatar === 'string' ? conversation.meta.avatar : null;
  const customHue = typeof conversation.meta?.avatarColor === 'string' ? conversation.meta.avatarColor : null;
  if (parseAvatarValue(customAvatar).kind !== 'initial') {
    return <EntityAvatar id={conversation.id} name={conversation.title} avatar={customAvatar} avatarColor={customHue} size={size} className={className} />;
  }
  const members = pickGroupCollageMembers(conversation, partners);
  if (members.length === 0) {
    const hue = resolveAvatarHue(conversation.id || conversation.title, customHue);
    return (
      <span
        className={`mbot-entity-avatar mbot-entity-avatar--${size}${className ? ` ${className}` : ''}`}
        style={{ backgroundColor: `var(--mbot-avatar-${hue}-bg)`, color: `var(--mbot-avatar-${hue}-fg)` }}
        aria-hidden="true"
      >
        <BuiltinAvatarIcon iconId="group" size={size === 'xs' ? 12 : size === 'sm' ? 15 : 18} />
      </span>
    );
  }
  if (members.length === 1) {
    const solo = members[0];
    return <EntityAvatar id={solo.partnerId} name={solo.name} avatar={solo.avatar} avatarColor={solo.avatarColor} size={size} className={className} />;
  }
  return <GroupAvatarCollageSvg members={members} rawId={rawId} size={size} className={className} />;
}
