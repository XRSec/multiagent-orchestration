/**
 * Purpose: Compact orphan Claude passive model notice with 1-click clear button when Claude providers are unavailable.
 * Context: Rendered inside DefaultPassiveModelsRow and PartnerPassiveModelsBar when !showClaude and a non-inherit Claude model remains persisted.
 * Exports/Usage: Export hasOrphanClaudePassiveModel and OrphanPassiveModelNotice from './OrphanPassiveModelNotice.tsx'.
 * Prerequisites: React 19 and ./smartRoutes.css (.mbot-sr-orphan-passive*).
 */
import { i18n } from '../../i18n/index.ts';

export interface OrphanPassiveModelNoticeProps {
  readonly value: string;
  readonly disabled?: boolean;
  readonly onClear: () => void;
}

export function hasOrphanClaudePassiveModel(value?: string | null): boolean {
  const clean = value?.trim();
  return Boolean(clean && clean !== 'inherit');
}

export function OrphanPassiveModelNotice({
  value,
  disabled = false,
  onClear,
}: OrphanPassiveModelNoticeProps) {
  return (
    <div className="mbot-sr-orphan-passive" data-testid="orphan-claude-passive-row">
      <span className="mbot-sr-orphan-passive__text">
        {i18n.t('providers:routes.orphan.claudeNotice', { value: value.trim() })}
      </span>
      <button
        type="button"
        className="mbot-sr-orphan-passive__clear"
        disabled={disabled}
        onClick={onClear}
      >
        {i18n.t('providers:common.actions.clear')}
      </button>
    </div>
  );
}
