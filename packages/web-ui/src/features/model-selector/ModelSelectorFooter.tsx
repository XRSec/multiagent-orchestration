/**
 * Purpose: Cindy-aligned bottom footer for UnifiedModelSelector (+ Configure Models and partner trigger on left, EffortSlider, Fast Mode & Ultracode on right).
 * Context: Provides quick access to partner pane toggling, engine settings, and runtime effort/Ultracode controls.
 * Exports/Usage: Export ModelSelectorFooter.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./EffortSlider.tsx, ./modelSelectorModel.ts, ./modelSelectorPartner.ts.
 */
import { useTranslation } from 'react-i18next';
import { Bot, Gauge, Plus, Zap } from 'lucide-react';
import { Tooltip } from '../../components/ui/index.ts';
import type { CatalogModelEntry, EffortLevel, HarnessId } from '../../types/index.ts';
import { EffortSlider } from './EffortSlider.tsx';
import { resolveFastModeControlState, resolveUltracodeControlState } from './modelSelectorModel.ts';
import {
  resolveActivePartnerName,
  type ModelSelectorPartnerPickerProps,
} from './modelSelectorPartner.ts';
import './modelSelectorPartnerBar.css';

interface ModelSelectorFooterProps {
  activeModel: CatalogModelEntry | undefined;
  activeEngine: HarnessId;
  activeEffort: EffortLevel;
  ultracode: boolean;
  fastMode?: boolean;
  partnerPicker?: ModelSelectorPartnerPickerProps;
  isPartnersPaneActive?: boolean;
  onTogglePartnersPane?: () => void;
  onEffortChange: (lvl: EffortLevel) => void;
  onToggleUltracode: (next: boolean) => void;
  onToggleFastMode?: (next: boolean) => void;
  onOpenSettings: () => void;
}

function FooterLeftActions({
  partnerPicker,
  isPartnersPaneActive,
  onTogglePartnersPane,
  onOpenSettings,
}: {
  partnerPicker?: ModelSelectorPartnerPickerProps;
  isPartnersPaneActive: boolean;
  onTogglePartnersPane?: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useTranslation('composer');
  const hasPartners = Boolean(partnerPicker && partnerPicker.partners.length > 0 && onTogglePartnersPane);
  const partnerBtnLabel = resolveActivePartnerName(partnerPicker);

  return (
    <div className="mbot-msel-footer__left">
      <button type="button" className="mbot-msel-footer__connect" onClick={onOpenSettings}>
        <Plus size={14} className="shrink-0" aria-hidden="true" />
        <span>{t('modelSelector.configureModels')}</span>
      </button>
      {hasPartners ? (
        <button
          type="button"
          data-model-selector-partners-trigger
          aria-pressed={isPartnersPaneActive}
          title={t('modelSelector.switchPartnerTitle', { name: partnerBtnLabel })}
          onClick={onTogglePartnersPane}
          className={`mbot-msel-footer__partners-btn${isPartnersPaneActive ? ' mbot-msel-footer__partners-btn--active' : ''}`}
        >
          <Bot size={13} className="shrink-0" aria-hidden="true" />
          <span className="mbot-msel-footer__partners-name">{partnerBtnLabel}</span>
        </button>
      ) : null}
    </div>
  );
}

function FooterUltracodeToggle({
  tooltip,
  active,
  onToggle,
}: {
  tooltip: string;
  active: boolean;
  onToggle: (next: boolean) => void;
}) {
  const { t } = useTranslation('composer');
  return (
    <Tooltip content={tooltip} side="top">
      <button
        type="button"
        data-model-selector-ultracode-toggle
        aria-pressed={active}
        aria-label={t('modelSelector.ultracodeAria')}
        onClick={() => onToggle(!active)}
        className={`mbot-msel-ultracode-pill-btn${active ? ' mbot-msel-ultracode-pill-btn--active' : ''}`}
      >
        <Zap size={13} strokeWidth={2.2} fill={active ? 'currentColor' : 'none'} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

function FooterFastModeToggle({
  tooltip,
  active,
  onToggle,
}: {
  tooltip: string;
  active: boolean;
  onToggle: (next: boolean) => void;
}) {
  const { t } = useTranslation('composer');
  return (
    <Tooltip content={tooltip} side="top">
      <button
        type="button"
        data-model-selector-fastmode-toggle
        aria-pressed={active}
        aria-label={t('modelSelector.fastModeAria')}
        onClick={() => onToggle(!active)}
        className={`mbot-msel-fastmode-pill-btn${active ? ' mbot-msel-fastmode-pill-btn--active' : ''}`}
      >
        <Gauge size={13} strokeWidth={2.2} aria-hidden="true" />
        <span className="mbot-msel-fastmode-pill-btn__label">{t('modelSelector.fastModeLabel')}</span>
      </button>
    </Tooltip>
  );
}

export function ModelSelectorFooter({
  activeModel, activeEngine, activeEffort, ultracode, fastMode = false,
  partnerPicker, isPartnersPaneActive = false, onTogglePartnersPane,
  onEffortChange, onToggleUltracode, onToggleFastMode, onOpenSettings,
}: ModelSelectorFooterProps) {
  const ultra = resolveUltracodeControlState(activeEngine, ultracode);
  const fast = resolveFastModeControlState(activeEngine, fastMode, activeModel);

  return (
    <div className="mbot-msel-footer" data-model-quick-config>
      <FooterLeftActions
        partnerPicker={partnerPicker}
        isPartnersPaneActive={isPartnersPaneActive}
        onTogglePartnersPane={onTogglePartnersPane}
        onOpenSettings={onOpenSettings}
      />
      <div className="mbot-msel-footer__controls">
        <div className="mbot-msel-footer__slider">
          <EffortSlider
            compact
            levels={activeModel?.effortLevels ?? ['low', 'medium', 'high']}
            value={activeEffort}
            onChange={onEffortChange}
          />
        </div>
        {fast.showToggle && onToggleFastMode ? (
          <FooterFastModeToggle tooltip={fast.tooltip} active={fast.activeBadge} onToggle={onToggleFastMode} />
        ) : null}
        {ultra.showToggle ? (
          <FooterUltracodeToggle tooltip={ultra.tooltip} active={Boolean(ultracode)} onToggle={onToggleUltracode} />
        ) : null}
      </div>
    </div>
  );
}
