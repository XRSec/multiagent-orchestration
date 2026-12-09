/**
 * Purpose: Compact searchable dropdown GroupMemberPicker for adding unregistered-to-group partners without rendering an inline row wall.
 * Context: Embedded in GroupMembersSection inside GroupSettingsDrawer; defaults closed and supports Esc/outside-click dismissal.
 * Exports/Usage: Export GroupMemberPicker, GroupMemberPickerProps, and pure filterAddablePartners from './GroupMemberPicker.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../sidebar/sidebarSelectors.ts, and ./TrajectoryTree.tsx.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Search } from 'lucide-react';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import type { RegisteredPartnerRecord } from '../../types/index.ts';
import { getPartnerDisplayName, getPartnerInitial } from '../sidebar/sidebarSelectors.ts';
import { getPartnerAvatarStyle } from './TrajectoryTree.tsx';

export interface GroupMemberPickerProps {
  addable: readonly RegisteredPartnerRecord[];
  allPartners: readonly RegisteredPartnerRecord[];
  busy: boolean;
  onAdd: (partnerId: string) => void;
}

export function filterAddablePartners(
  addable: readonly RegisteredPartnerRecord[],
  query: string,
  allPartners: readonly RegisteredPartnerRecord[],
): RegisteredPartnerRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...addable];
  return addable.filter((partner) => {
    const displayName = getPartnerDisplayName(partner.partnerId, allPartners).toLowerCase();
    const id = partner.partnerId.toLowerCase();
    const atId = `@${id}`;
    const desc = (partner.description ?? '').toLowerCase();
    return displayName.includes(q) || id.includes(q) || atId.includes(q) || desc.includes(q);
  });
}

function usePickerDismiss(
  open: boolean,
  rootRef: RefObject<HTMLDivElement | null>,
  onClose: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Node && rootRef.current && !rootRef.current.contains(target)) onClose();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, rootRef, onClose]);
}

function PickerPartnerRow({ partner, displayName, busy, onAdd }: {
  partner: RegisteredPartnerRecord;
  displayName: string;
  busy: boolean;
  onAdd: (partnerId: string) => void;
}) {
  return (
    <div className="mbot-gmp__row" data-testid={`group-add-partner-row-${partner.partnerId}`}>
      <div className="mbot-gmp__row-main">
        <span className="mbot-gmp__avatar" style={getPartnerAvatarStyle(partner.partnerId)} aria-hidden="true">
          {getPartnerInitial(displayName)}
        </span>
        <div className="mbot-gmp__info">
          <div className="mbot-gmp__name-row">
            <span className="mbot-gmp__name">{displayName}</span>
            <Badge tone="neutral" size="xs">{partner.defaultHarness}</Badge>
          </div>
          <span className="mbot-gmp__id">@{partner.partnerId}</span>
        </div>
      </div>
      <Button
        variant="secondary"
        size="xs"
        disabled={busy}
        data-testid={`add-member-${partner.partnerId}`}
        onClick={() => onAdd(partner.partnerId)}
      >
        <span>+ 加入</span>
      </Button>
    </div>
  );
}

function PickerPopover({ filtered, allPartners, query, busy, onQueryChange, onAdd }: {
  filtered: readonly RegisteredPartnerRecord[];
  allPartners: readonly RegisteredPartnerRecord[];
  query: string;
  busy: boolean;
  onQueryChange: (next: string) => void;
  onAdd: (partnerId: string) => void;
}) {
  return (
    <div className="mbot-gmp__popover" data-testid="group-add-partner-popover" role="dialog" aria-label="添加群成员">
      <Input
        size="sm"
        wrapperClassName="mbot-gmp__search"
        leading={<Search size={13} />}
        value={query}
        autoFocus
        placeholder="搜索伙伴名称或 @id..."
        aria-label="搜索可添加伙伴"
        data-testid="group-add-partner-search"
        onChange={(e) => onQueryChange(e.target.value)}
      />
      <div className="mbot-gmp__list" data-testid="group-addable-partners">
        {filtered.length === 0 ? (
          <div className="mbot-gmp__empty" data-testid="group-add-partner-empty">未找到匹配的伙伴</div>
        ) : (
          filtered.map((partner) => (
            <PickerPartnerRow
              key={partner.partnerId}
              partner={partner}
              displayName={getPartnerDisplayName(partner.partnerId, allPartners)}
              busy={busy}
              onAdd={onAdd}
            />
          ))
        )}
      </div>
    </div>
  );
}

export function GroupMemberPicker({ addable, allPartners, busy, onAdd }: GroupMemberPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (addable.length === 0) setOpen(false);
  }, [addable.length]);

  useEffect(() => {
    if (!open) { setQuery(''); return; }
    rootRef.current?.querySelector<HTMLInputElement>('[data-testid="group-add-partner-search"]')?.focus();
  }, [open]);

  usePickerDismiss(open, rootRef, () => setOpen(false));
  const filtered = filterAddablePartners(addable, query, allPartners);

  return (
    <div className="mbot-gmp" ref={rootRef}>
      <Button
        variant="secondary"
        size="xs"
        className="mbot-gmp__trigger"
        disabled={addable.length === 0 || busy}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={addable.length === 0 ? '所有已注册伙伴均已加入本群' : '添加伙伴到群聊'}
        data-testid="group-add-partner-trigger"
        onClick={() => setOpen((prev) => !prev)}
      >
        <span>+ 添加伙伴</span>
        <span className="mbot-gmp__count">{addable.length}</span>
      </Button>
      {open ? (
        <PickerPopover
          filtered={filtered}
          allPartners={allPartners}
          query={query}
          busy={busy}
          onQueryChange={setQuery}
          onAdd={onAdd}
        />
      ) : null}
    </div>
  );
}
