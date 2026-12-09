/**
 * Purpose: Partner selection pane rendered inside UnifiedModelSelector when the 'partners' rail or footer trigger is active.
 * Context: Supports both solo click-to-switch and group multi-select with replyMode toggling when callbacks are provided.
 * Exports/Usage: Export ModelSelectorPartnerPage.
 * Prerequisites: React 19, lucide-react, ./modelSelectorPartner.ts, ./modelSelectorPartnerBar.css.
 */
import { Bot, Check } from 'lucide-react';
import type { GroupReplyMode } from '../../types/index.ts';
import {
  resolveModelSelectorPartnerChips,
  type ModelSelectorPartnerChipView,
  type ModelSelectorPartnerPickerProps,
  type PartnerPickerMode,
} from './modelSelectorPartner.ts';
import './modelSelectorPartnerBar.css';

function PartnerModeSwitcher({
  mode,
  onModeChange,
}: {
  mode: PartnerPickerMode;
  onModeChange: (next: PartnerPickerMode) => void;
}) {
  return (
    <div className="mbot-msel-partner-seg" role="group" aria-label="对话模式">
      <button
        type="button"
        data-partner-mode="solo"
        aria-pressed={mode === 'solo'}
        className={`mbot-msel-partner-seg__btn${mode === 'solo' ? ' mbot-msel-partner-seg__btn--active' : ''}`}
        onClick={() => onModeChange('solo')}
      >
        单聊
      </button>
      <button
        type="button"
        data-partner-mode="group"
        aria-pressed={mode === 'group'}
        className={`mbot-msel-partner-seg__btn${mode === 'group' ? ' mbot-msel-partner-seg__btn--active' : ''}`}
        onClick={() => onModeChange('group')}
      >
        群聊
      </button>
    </div>
  );
}

function PartnerReplyModeBar({
  replyMode,
  onReplyModeChange,
}: {
  replyMode: GroupReplyMode;
  onReplyModeChange: (mode: GroupReplyMode) => void;
}) {
  const normalized: 'lead' | 'mentioned' = replyMode === 'mentioned' ? 'mentioned' : 'lead';
  return (
    <div className="mbot-msel-partner-reply-bar" data-partner-reply-bar>
      <span className="mbot-msel-partner-reply-bar__label">群聊回复</span>
      <div className="mbot-msel-partner-seg" role="group" aria-label="群聊回复模式">
        <button
          type="button"
          data-reply-mode="lead"
          aria-pressed={normalized === 'lead'}
          title="未指定时负责人接话"
          aria-label="未指定时负责人接话"
          className={`mbot-msel-partner-seg__btn${normalized === 'lead' ? ' mbot-msel-partner-seg__btn--active' : ''}`}
          onClick={() => onReplyModeChange('lead')}
        >
          负责人接话
        </button>
        <button
          type="button"
          data-reply-mode="mentioned"
          aria-pressed={normalized === 'mentioned'}
          title="仅 @ 点名回复"
          aria-label="仅 @ 点名回复"
          className={`mbot-msel-partner-seg__btn${normalized === 'mentioned' ? ' mbot-msel-partner-seg__btn--active' : ''}`}
          onClick={() => onReplyModeChange('mentioned')}
        >
          仅 @ 点名
        </button>
      </div>
    </div>
  );
}

function PartnerOptionRow({
  partner,
  isGroup,
  onSelect,
}: {
  partner: ModelSelectorPartnerChipView;
  isGroup: boolean;
  onSelect: (partnerId: string) => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={partner.active}
      data-partner-option={partner.id}
      className={`mbot-msel-row${partner.active ? ' mbot-msel-row--selected' : ''}`}
      onClick={() => onSelect(partner.id)}
    >
      <div className="mbot-msel-row__left">
        <span className="mbot-msel-row__mark">
          <Bot size={14} aria-hidden="true" />
        </span>
        <span className="mbot-msel-row__name">{partner.name}</span>
        {partner.isDefault ? <span className="mbot-msel-partner-tag">默认</span> : null}
      </div>
      <div className="mbot-msel-row__tuple">
        {isGroup ? (
          <span
            className={`mbot-msel-partner-check${partner.active ? ' mbot-msel-partner-check--active' : ''}`}
            aria-hidden="true"
          >
            {partner.active ? <Check size={11} strokeWidth={2.6} /> : null}
          </span>
        ) : partner.active ? (
          <Check size={13} strokeWidth={2.4} className="mbot-msel-row__check-icon" />
        ) : null}
      </div>
    </button>
  );
}

function PartnerPageHeader({
  mode,
  onModeChange,
  onBackToModels,
}: {
  mode: PartnerPickerMode;
  onModeChange?: (next: PartnerPickerMode) => void;
  onBackToModels: () => void;
}) {
  return (
    <div className="mbot-msel-rail-header">
      <span className="mbot-msel-rail-header__title">选择伙伴</span>
      <div className="mbot-msel-partner-header__actions">
        {onModeChange ? <PartnerModeSwitcher mode={mode} onModeChange={onModeChange} /> : null}
        <button type="button" className="mbot-msel-partner-page__back" onClick={onBackToModels}>
          选择模型
        </button>
      </div>
    </div>
  );
}

function PartnerOptionList({
  items,
  isGroup,
  onSelect,
}: {
  items: readonly ModelSelectorPartnerChipView[];
  isGroup: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div
      className="mbot-msel-list"
      role="listbox"
      aria-label="协作伙伴列表"
      aria-multiselectable={isGroup || undefined}
    >
      {items.map((partner) => (
        <PartnerOptionRow key={partner.id} partner={partner} isGroup={isGroup} onSelect={onSelect} />
      ))}
      {items.length === 0 ? <div className="mbot-msel-empty">未找到匹配的伙伴</div> : null}
    </div>
  );
}

export function ModelSelectorPartnerPage({
  partnerPicker,
  searchQuery = '',
  onBackToModels,
}: {
  partnerPicker: ModelSelectorPartnerPickerProps;
  searchQuery?: string;
  onBackToModels: () => void;
}) {
  const items = resolveModelSelectorPartnerChips(partnerPicker, searchQuery);
  const supportsGroup = Boolean(partnerPicker.onModeChange && partnerPicker.onTogglePartner);
  const mode: PartnerPickerMode = partnerPicker.mode === 'group' && supportsGroup ? 'group' : 'solo';
  const isGroup = mode === 'group';
  const handleSelect = (id: string) => (isGroup ? partnerPicker.onTogglePartner?.(id) : partnerPicker.onSelectPartner(id));

  return (
    <div className="mbot-msel-main" data-model-partner-page>
      <PartnerPageHeader
        mode={mode}
        onModeChange={supportsGroup ? partnerPicker.onModeChange : undefined}
        onBackToModels={onBackToModels}
      />
      {isGroup && partnerPicker.onReplyModeChange ? (
        <PartnerReplyModeBar
          replyMode={partnerPicker.replyMode ?? 'lead'}
          onReplyModeChange={partnerPicker.onReplyModeChange}
        />
      ) : null}
      <PartnerOptionList items={items} isGroup={isGroup} onSelect={handleSelect} />
    </div>
  );
}
