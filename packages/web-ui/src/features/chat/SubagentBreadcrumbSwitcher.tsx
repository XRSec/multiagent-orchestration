/**
 * Purpose: Level-2 breadcrumb quick switcher trigger and popover listing ranked subagents and Broker-managed harnesses.
 * Context: Anchored to the Level-2 conversation segment inside ConversationRouteBreadcrumbs for fast L3 switching.
 * Exports/Usage: Export SubagentBreadcrumbSwitcher and SubagentBreadcrumbSwitcherProps from './SubagentBreadcrumbSwitcher.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/subagentRouteModel.ts, ../../types/index.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import {
  formatRelativeUpdateTime,
  isSubagentOptionSelected,
  type SubagentRouteEntryStatus,
  type SubagentRouteOption,
} from '../../store/subagentRouteModel.ts';
import type { SubagentPaneEntry } from '../../types/index.ts';

export interface SubagentBreadcrumbSwitcherProps {
  options: readonly SubagentRouteOption[];
  selectedPane: SubagentPaneEntry | null;
  open: boolean;
  onToggle: () => void;
  onSelectOption: (option: SubagentRouteOption) => void;
}

function SwitcherStatusDot({ status }: { status: SubagentRouteEntryStatus }) {
  const { t } = useTranslation('chat');
  if (status === 'running' || status === 'pending') {
    return <span className="mbot-hub-dot mbot-hub-dot--pulse" aria-label={t('trajectory.statusRunning')} />;
  }
  if (status === 'failed') {
    return <span className="mbot-crumb-switcher__dot mbot-crumb-switcher__dot--failed" aria-label={t('trajectory.statusFailed')} />;
  }
  return <span className="mbot-crumb-switcher__dot mbot-crumb-switcher__dot--completed" aria-label={t('trajectory.statusCompleted')} />;
}

function SwitcherOptionRow({
  option,
  selected,
  nowMs,
  onSelect,
}: {
  option: SubagentRouteOption;
  selected: boolean;
  nowMs: number;
  onSelect: () => void;
}) {
  const relTime = formatRelativeUpdateTime(option.updatedAtMs, nowMs);
  const showTitle = Boolean(option.title && option.title !== option.roleLabel);

  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      className={`mbot-crumb-switcher__row${selected ? ' mbot-crumb-switcher__row--selected' : ''}`}
      data-testid="subagent-breadcrumb-switcher-row"
      title={showTitle ? `${option.roleLabel} · ${option.title}` : option.roleLabel}
      onClick={onSelect}
    >
      <span className="mbot-crumb-switcher__status">
        <SwitcherStatusDot status={option.status} />
      </span>
      <span className="mbot-crumb-switcher__main">
        <span className="mbot-crumb-switcher__top">
          <span className="mbot-crumb-switcher__role">{option.roleLabel}</span>
          {option.depth > 1 ? <Badge tone="neutral" size="xs">L{option.depth}</Badge> : null}
          {option.brokerManaged ? <Badge tone="info" size="xs">Broker</Badge> : null}
        </span>
        {showTitle ? <span className="mbot-crumb-switcher__title">{option.title}</span> : null}
      </span>
      <span className="mbot-crumb-switcher__aside">
        {relTime ? <span className="mbot-crumb-switcher__time">{relTime}</span> : null}
        {selected ? <Check size={12} className="mbot-crumb-switcher__check" aria-hidden="true" /> : null}
      </span>
    </button>
  );
}

function useLivePopoverNow(open: boolean): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, [open]);
  return nowMs;
}

function SwitcherPopover({
  options,
  selectedPane,
  nowMs,
  onSelectOption,
}: {
  options: readonly SubagentRouteOption[];
  selectedPane: SubagentPaneEntry | null;
  nowMs: number;
  onSelectOption: (option: SubagentRouteOption) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div
      className="mbot-crumb-switcher__popover"
      role="menu"
      aria-label={t('trajectory.switcherPopoverAria')}
      data-testid="subagent-breadcrumb-switcher-popover"
    >
      <div className="mbot-crumb-switcher__head">
        <span>{t('trajectory.switcherPopoverTitle')}</span>
        <span className="mbot-crumb-switcher__count">{options.length}</span>
      </div>
      <div className="mbot-crumb-switcher__list">
        {options.map((option) => (
          <SwitcherOptionRow
            key={option.id}
            option={option}
            selected={isSubagentOptionSelected(option, selectedPane)}
            nowMs={nowMs}
            onSelect={() => onSelectOption(option)}
          />
        ))}
      </div>
    </div>
  );
}

export function SubagentBreadcrumbSwitcher({
  options,
  selectedPane,
  open,
  onToggle,
  onSelectOption,
}: SubagentBreadcrumbSwitcherProps) {
  const { t } = useTranslation('chat');
  const nowMs = useLivePopoverNow(open);
  if (options.length === 0) return null;

  return (
    <>
      <button
        type="button"
        className={`mbot-crumb-switcher-btn${open ? ' mbot-crumb-switcher-btn--open' : ''}`}
        aria-label={t('trajectory.switcherBtnAria', { count: options.length })}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('trajectory.switcherBtnTitle', { count: options.length })}
        data-testid="subagent-breadcrumb-switcher-btn"
        onClick={onToggle}
      >
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open ? <SwitcherPopover options={options} selectedPane={selectedPane} nowMs={nowMs} onSelectOption={onSelectOption} /> : null}
    </>
  );
}
