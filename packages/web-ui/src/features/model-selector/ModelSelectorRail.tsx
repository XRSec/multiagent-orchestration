/**
 * Purpose: Left vertical rail and crisp engine brand marks for Cindy-style UnifiedModelSelector.
 * Context: Renders recent / favorites / all / divider / Antigravity / Claude Code rail buttons.
 * Exports/Usage: Export ModelSelectorRail and EngineMarkIcon.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./modelSelectorModel.ts.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, History, LayoutGrid, Sparkles, Star } from 'lucide-react';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { HarnessId } from '../../types/index.ts';
import { isClaudeHarnessAvailable } from '../settings/providerAvailability.ts';
import { MODEL_RAIL_META } from './modelSelectorModel.ts';
import type { SelectorPaneRail } from './modelSelectorPartner.ts';

export function EngineMarkIcon({ engine, size = 15 }: { engine: HarnessId; size?: number }) {
  if (engine === 'claude-code') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M8 1.5v13M2.37 4.75l11.26 6.5M13.63 4.75L2.37 11.25"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 1.75L9.85 6.15L14.25 8L9.85 9.85L8 14.25L6.15 9.85L1.75 8L6.15 6.15L8 1.75Z"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function RailItemButton({
  rail,
  active,
  disabled = false,
  tooltipOverride,
  onSelect,
  children,
}: {
  rail: SelectorPaneRail;
  active: boolean;
  disabled?: boolean;
  tooltipOverride?: string | null;
  onSelect: (rail: SelectorPaneRail) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('composer');
  const label = tooltipOverride?.trim() || (rail === 'partners' ? t('partner.fallback') : MODEL_RAIL_META[rail].tooltip);
  return (
    <button
      type="button"
      disabled={disabled}
      title={label}
      aria-label={label}
      aria-pressed={active}
      data-rail-item={rail}
      onClick={() => onSelect(rail)}
      className={`mbot-msel-rail__btn${active ? ' mbot-msel-rail__btn--active' : ''}`}
    >
      {children}
    </button>
  );
}

function RailPrimaryGroup({
  activeRail,
  routeCount = 0,
  onSelectRail,
}: {
  activeRail: SelectorPaneRail;
  routeCount?: number;
  onSelectRail: (rail: SelectorPaneRail) => void;
}) {
  const { t } = useTranslation('composer');
  const routesTooltip = routeCount > 0 ? t('modelSelector.routesTooltipCount', { count: routeCount }) : MODEL_RAIL_META.routes.tooltip;
  return (
    <>
      <RailItemButton rail="recent" active={activeRail === 'recent'} onSelect={onSelectRail}>
        <History size={16} />
      </RailItemButton>
      <RailItemButton rail="favorites" active={activeRail === 'favorites'} onSelect={onSelectRail}>
        <Star size={16} fill={activeRail === 'favorites' ? 'currentColor' : 'none'} />
      </RailItemButton>
      <RailItemButton
        rail="routes"
        active={activeRail === 'routes'}
        tooltipOverride={routesTooltip}
        onSelect={onSelectRail}
      >
        <Sparkles size={16} />
        {routeCount > 0 ? <span className="mbot-msel-rail__badge">{routeCount}</span> : null}
      </RailItemButton>
      <RailItemButton rail="all" active={activeRail === 'all'} onSelect={onSelectRail}>
        <LayoutGrid size={16} />
      </RailItemButton>
    </>
  );
}

function RailEngineGroup({
  activeRail,
  engineFilter,
  claudeLabel,
  showClaudeEngine,
  onSelectRail,
}: {
  activeRail: SelectorPaneRail;
  engineFilter: HarnessId | 'all';
  claudeLabel?: string | null;
  showClaudeEngine: boolean;
  onSelectRail: (rail: SelectorPaneRail) => void;
}) {
  return (
    <>
      <RailItemButton
        rail="agy"
        active={activeRail === 'agy'}
        disabled={engineFilter === 'claude-code'}
        onSelect={onSelectRail}
      >
        <EngineMarkIcon engine="agy" size={16} />
      </RailItemButton>
      {showClaudeEngine ? (
        <RailItemButton
          rail="claude-code"
          active={activeRail === 'claude-code'}
          disabled={engineFilter === 'agy'}
          tooltipOverride={claudeLabel}
          onSelect={onSelectRail}
        >
          <EngineMarkIcon engine="claude-code" size={15} />
        </RailItemButton>
      ) : null}
    </>
  );
}

export function ModelSelectorRail({
  activeRail,
  engineFilter = 'all',
  claudeLabel,
  routeCount = 0,
  showPartnersRail = false,
  onSelectRail,
}: {
  activeRail: SelectorPaneRail;
  engineFilter?: HarnessId | 'all';
  claudeLabel?: string | null;
  routeCount?: number;
  showPartnersRail?: boolean;
  onSelectRail: (rail: SelectorPaneRail) => void;
}) {
  const { t } = useTranslation('composer');
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const showClaudeEngine =
    isClaudeHarnessAvailable(claudeProviders, activeClaudeProviderId) ||
    engineFilter === 'claude-code';
  return (
    <nav className="mbot-msel-rail" aria-label={t('modelSelector.railNavAria')}>
      <RailPrimaryGroup activeRail={activeRail} routeCount={routeCount} onSelectRail={onSelectRail} />
      <div className="mbot-msel-rail__sep" aria-hidden="true" />
      <RailEngineGroup
        activeRail={activeRail}
        engineFilter={engineFilter}
        claudeLabel={claudeLabel}
        showClaudeEngine={showClaudeEngine}
        onSelectRail={onSelectRail}
      />
      {showPartnersRail ? (
        <>
          <div className="mbot-msel-rail__sep" aria-hidden="true" />
          <RailItemButton rail="partners" active={activeRail === 'partners'} onSelect={onSelectRail}>
            <Bot size={16} />
          </RailItemButton>
        </>
      ) : null}
    </nav>
  );
}
