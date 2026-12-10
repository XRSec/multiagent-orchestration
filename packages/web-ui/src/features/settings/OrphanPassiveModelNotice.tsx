/**
 * Purpose: Compact orphan Claude passive model notice with 1-click clear button when Claude providers are unavailable.
 * Context: Rendered inside DefaultPassiveModelsRow and PartnerPassiveModelsBar when !showClaude and a non-inherit Claude model remains persisted.
 * Exports/Usage: Export hasOrphanClaudePassiveModel and OrphanPassiveModelNotice from './OrphanPassiveModelNotice.tsx'.
 * Prerequisites: React 19 and ./smartRoutes.css (.mbot-sr-orphan-passive*).
 */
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
        {`Claude 被动模型 (${value.trim()}) · 供应商已不可用（不会执行）`}
      </span>
      <button
        type="button"
        className="mbot-sr-orphan-passive__clear"
        disabled={disabled}
        onClick={onClear}
      >
        清除
      </button>
    </div>
  );
}
