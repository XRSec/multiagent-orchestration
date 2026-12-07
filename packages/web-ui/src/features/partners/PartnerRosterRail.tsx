/**
 * Purpose: Left master roster rail for Cindy-style 2-pane Partner Settings view.
 * Context: Provides search filtering, quick "+ 新建伙伴" creation trigger, hot reload, and direct partner chat launch.
 * Exports/Usage: Export PartnerRosterRail and PartnerRosterRailProps from './PartnerRosterRail.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../sidebar/sidebarSelectors.ts.
 */
import { MessageSquare, Plus, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import { Badge, Button, Input, Tooltip } from '../../components/ui/index.ts';
import type { RegisteredPartnerRecord } from '../../types/index.ts';
import { getPartnerDisplayName, getPartnerInitial } from '../sidebar/sidebarSelectors.ts';
import { isDefaultPartnerId } from './partnerEditorModel.ts';

export interface PartnerRosterRailProps {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly totalCount: number;
  readonly selectedId: string | null;
  readonly searchQuery: string;
  readonly reloading: boolean;
  readonly startingChatId?: string | null;
  readonly onSearchChange: (next: string) => void;
  readonly onSelectPartner: (partnerId: string) => void;
  readonly onCreatePartner: () => void;
  readonly onReload: () => void;
  readonly onRestoreBundled?: () => void;
  readonly onOpenDedicatedChat: (partner: RegisteredPartnerRecord) => void;
}

function PartnerRailRow({
  partner,
  selected,
  startingChat,
  onSelect,
  onOpenChat,
}: {
  readonly partner: RegisteredPartnerRecord;
  readonly selected: boolean;
  readonly startingChat: boolean;
  readonly onSelect: () => void;
  readonly onOpenChat: () => void;
}) {
  const displayName = getPartnerDisplayName(partner.partnerId, [partner]);
  const initial = getPartnerInitial(displayName);
  const isDefault = isDefaultPartnerId(partner.partnerId);
  const subText = partner.description.trim() || (partner.defaultModel ?? partner.model ?? '').trim() || `@${isDefault ? 'default' : partner.partnerId}`;

  return (
    <div className={`mbot-partner-row${selected ? ' mbot-partner-row--selected' : ''}`} role="listitem">
      <button type="button" className="mbot-partner-row__main" aria-current={selected ? 'true' : undefined} onClick={onSelect}>
        <span className="mbot-partner-row__avatar" aria-hidden="true">{initial}</span>
        <span className="mbot-partner-row__body">
          <span className="mbot-partner-row__top">
            <span className="mbot-partner-row__name">{displayName}</span>
            {isDefault ? <Badge tone="accent" size="xs">默认</Badge> : null}
          </span>
          <span className="mbot-partner-row__sub">{subText}</span>
        </span>
      </button>
      <Tooltip content={`进入与 ${displayName} 的专属对话`}>
        <button type="button" className="mbot-partner-row__chat" aria-label={`进入 ${displayName} 对话`} disabled={startingChat} onClick={onOpenChat}>
          <MessageSquare size={13} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  );
}

function RosterRailHeader({ totalCount, searchQuery, reloading, onSearchChange, onReload, onRestoreBundled }: {
  readonly totalCount: number;
  readonly searchQuery: string;
  readonly reloading: boolean;
  readonly onSearchChange: (next: string) => void;
  readonly onReload: () => void;
  readonly onRestoreBundled?: () => void;
}) {
  const clearBtn = searchQuery ? (
    <Button variant="ghost" size="xs" iconOnly aria-label="清空伙伴搜索" onClick={() => onSearchChange('')}>
      <X size={12} />
    </Button>
  ) : null;

  return (
    <div className="mbot-partners-rail__header">
      <div className="mbot-partners-rail__title-row">
        <div className="mbot-partners-rail__title-wrap">
          <h2 className="mbot-partners-rail__title">伙伴</h2>
          <Badge tone="neutral" size="xs" mono>{totalCount}</Badge>
        </div>
        <div className="mbot-partners-rail__header-actions">
          <Tooltip content="恢复或重置内置伙伴">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="restore-bundled-partners-btn"
              aria-label="恢复内置伙伴"
              onClick={onRestoreBundled}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>恢复内置</span>
            </Button>
          </Tooltip>
          <Tooltip content="热重载本地伙伴目录">
            <Button type="button" variant="ghost" size="xs" iconOnly loading={reloading} aria-label="热重载伙伴目录" onClick={onReload}>
              {!reloading ? <RefreshCw size={13} /> : null}
            </Button>
          </Tooltip>
        </div>
      </div>
      <Input size="sm" value={searchQuery} placeholder="搜索伙伴…" aria-label="搜索伙伴列表" leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} trailing={clearBtn} onChange={(e) => onSearchChange(e.target.value)} />
    </div>
  );
}

export function PartnerRosterRail(props: PartnerRosterRailProps) {
  return (
    <aside className="mbot-partners-rail" aria-label="伙伴列表导航">
      <RosterRailHeader totalCount={props.totalCount} searchQuery={props.searchQuery} reloading={props.reloading} onSearchChange={props.onSearchChange} onReload={props.onReload} onRestoreBundled={props.onRestoreBundled} />
      <div className="mbot-partners-rail__list" role="list">
        {props.partners.length === 0 ? (
          <div className="mbot-partners-rail__empty">{props.totalCount === 0 ? '暂无已注册伙伴' : '无匹配伙伴'}</div>
        ) : (
          props.partners.map((partner) => (
            <PartnerRailRow
              key={partner.partnerId}
              partner={partner}
              selected={partner.partnerId === props.selectedId}
              startingChat={props.startingChatId === partner.partnerId}
              onSelect={() => props.onSelectPartner(partner.partnerId)}
              onOpenChat={() => props.onOpenDedicatedChat(partner)}
            />
          ))
        )}
      </div>
      <div className="mbot-partners-rail__footer">
        <Button type="button" variant="secondary" size="sm" style={{ width: '100%' }} onClick={props.onCreatePartner}>
          <Plus size={14} aria-hidden="true" />
          <span>新建伙伴</span>
        </Button>
      </div>
    </aside>
  );
}
