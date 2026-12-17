/**
 * Purpose: Shared 4-tier PermissionModeOptionList used by both in-chat/home popovers and GeneralSettingsSection.
 * Context: Renders Hand / CodeXml / Sparkles / LockOpen icons, unified label + description copy, and right-side Checkmark.
 * Exports/Usage: Export PERMISSION_MODE_ICONS, PERMISSION_MODE_ORDER, and PermissionModeOptionList.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./modelSelectorModel.ts.
 */
import { useTranslation } from 'react-i18next';
import { Check, Shield, ShieldCheck, ShieldOff, Sparkles, type LucideIcon } from 'lucide-react';
import { PERMISSION_MODES, type PermissionMode } from '../../types/index.ts';
import { PERMISSION_MODE_META } from './modelSelectorModel.ts';
import './permissionModeList.css';

export const PERMISSION_MODE_ICONS: Record<PermissionMode, LucideIcon> = {
  default: Shield,
  'accept-edits': ShieldCheck,
  auto: Sparkles,
  bypass: ShieldOff,
};

export const PERMISSION_MODE_ORDER: readonly PermissionMode[] = PERMISSION_MODES;

function PermissionModeOptionRow({
  mode,
  selected,
  onClick,
}: {
  mode: PermissionMode;
  selected: boolean;
  onClick: (mode: PermissionMode) => void;
}) {
  useTranslation('composer');
  const Icon = PERMISSION_MODE_ICONS[mode];
  const meta = PERMISSION_MODE_META[mode];
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      className={`mbot-perm-row${selected ? ' mbot-perm-row--active' : ''}${mode === 'bypass' ? ' mbot-perm-row--warn' : ''}`}
      onClick={() => onClick(mode)}
    >
      <Icon size={16} className="mbot-perm-row__icon" aria-hidden="true" />
      <span className="mbot-perm-row__body">
        <span className="mbot-perm-row__title">{meta.label}</span>
        <span className="mbot-perm-row__desc">{meta.hint}</span>
      </span>
      {selected ? <Check size={14} className="mbot-perm-row__check" aria-hidden="true" /> : null}
    </button>
  );
}

export function PermissionModeOptionList({
  value,
  ariaLabel,
  className = '',
  onSelectMode,
}: {
  value: PermissionMode;
  ariaLabel?: string;
  className?: string;
  onSelectMode: (mode: PermissionMode) => void;
}) {
  const { t } = useTranslation('composer');
  const listClass = className ? `mbot-perm-list ${className}` : 'mbot-perm-list';
  return (
    <div className={listClass} role="radiogroup" aria-label={ariaLabel ?? t('permissionMode.listAria')}>
      {PERMISSION_MODE_ORDER.map((mode) => (
        <PermissionModeOptionRow
          key={mode}
          mode={mode}
          selected={value === mode}
          onClick={onSelectMode}
        />
      ))}
    </div>
  );
}
