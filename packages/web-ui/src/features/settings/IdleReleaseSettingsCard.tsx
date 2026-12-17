/**
 * Purpose: Tiered idle session release and LRU resident cap settings card for GeneralSettingsSection.
 * Context: Configures primaryMinutes, automatedMinutes, companionMinutes, and maxIdleResident with custom backend fallback options.
 * Exports/Usage: Export IdleReleaseSettingsCard, IDLE_RELEASE_FIELDS, and buildIdleReleaseSelectOptions.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts.
 */
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, Layers, MessageSquare, Sparkles } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type { IdleReleaseSettings } from '../../types/index.ts';

export interface IdleReleaseSelectOption {
  readonly value: number;
  readonly label: string;
}

export interface IdleReleaseFieldConfig {
  readonly key: keyof IdleReleaseSettings;
  readonly title: string;
  readonly desc: string;
  readonly customSuffix: string;
  readonly options: readonly IdleReleaseSelectOption[];
}

type IdleOptionKey =
  | `settings:idleRelease.fields.primaryMinutes.opt${0 | 5 | 15 | 30 | 60 | 90}`
  | `settings:idleRelease.fields.automatedMinutes.opt${0 | 2 | 3 | 5 | 15}`
  | `settings:idleRelease.fields.companionMinutes.opt${0 | 3 | 5 | 10 | 30}`
  | `settings:idleRelease.fields.maxIdleResident.opt${0 | 4 | 8 | 12 | 16}`;

type IdleOptionSpec = {
  readonly value: number;
  readonly labelKey: IdleOptionKey;
};

function createIdleFieldConfig(
  key: keyof IdleReleaseSettings,
  optionSpecs: readonly IdleOptionSpec[],
): IdleReleaseFieldConfig {
  return {
    key,
    get title() { return i18n.t(`settings:idleRelease.fields.${key}.title`); },
    get desc() { return i18n.t(`settings:idleRelease.fields.${key}.desc`); },
    get customSuffix() { return i18n.t(`settings:idleRelease.fields.${key}.customSuffix`); },
    get options() {
      return optionSpecs.map((spec) => ({
        value: spec.value,
        label: i18n.t(spec.labelKey),
      }));
    },
  };
}

export const IDLE_RELEASE_FIELDS: readonly IdleReleaseFieldConfig[] = [
  createIdleFieldConfig('primaryMinutes', [
    { value: 5, labelKey: 'settings:idleRelease.fields.primaryMinutes.opt5' },
    { value: 15, labelKey: 'settings:idleRelease.fields.primaryMinutes.opt15' },
    { value: 30, labelKey: 'settings:idleRelease.fields.primaryMinutes.opt30' },
    { value: 60, labelKey: 'settings:idleRelease.fields.primaryMinutes.opt60' },
    { value: 90, labelKey: 'settings:idleRelease.fields.primaryMinutes.opt90' },
    { value: 0, labelKey: 'settings:idleRelease.fields.primaryMinutes.opt0' },
  ]),
  createIdleFieldConfig('automatedMinutes', [
    { value: 2, labelKey: 'settings:idleRelease.fields.automatedMinutes.opt2' },
    { value: 3, labelKey: 'settings:idleRelease.fields.automatedMinutes.opt3' },
    { value: 5, labelKey: 'settings:idleRelease.fields.automatedMinutes.opt5' },
    { value: 15, labelKey: 'settings:idleRelease.fields.automatedMinutes.opt15' },
    { value: 0, labelKey: 'settings:idleRelease.fields.automatedMinutes.opt0' },
  ]),
  createIdleFieldConfig('companionMinutes', [
    { value: 3, labelKey: 'settings:idleRelease.fields.companionMinutes.opt3' },
    { value: 5, labelKey: 'settings:idleRelease.fields.companionMinutes.opt5' },
    { value: 10, labelKey: 'settings:idleRelease.fields.companionMinutes.opt10' },
    { value: 30, labelKey: 'settings:idleRelease.fields.companionMinutes.opt30' },
    { value: 0, labelKey: 'settings:idleRelease.fields.companionMinutes.opt0' },
  ]),
  createIdleFieldConfig('maxIdleResident', [
    { value: 4, labelKey: 'settings:idleRelease.fields.maxIdleResident.opt4' },
    { value: 8, labelKey: 'settings:idleRelease.fields.maxIdleResident.opt8' },
    { value: 12, labelKey: 'settings:idleRelease.fields.maxIdleResident.opt12' },
    { value: 16, labelKey: 'settings:idleRelease.fields.maxIdleResident.opt16' },
    { value: 0, labelKey: 'settings:idleRelease.fields.maxIdleResident.opt0' },
  ]),
];

const FIELD_ICONS: Readonly<Record<keyof IdleReleaseSettings, typeof MessageSquare>> = {
  primaryMinutes: MessageSquare,
  automatedMinutes: Bot,
  companionMinutes: Sparkles,
  maxIdleResident: Layers,
};

const SELECT_STYLE: CSSProperties = {
  height: 30,
  minWidth: 164,
  padding: '0 10px',
  borderRadius: 'var(--radius-composer)',
  border: '1px solid var(--border-subtle)',
  backgroundColor: 'var(--bg-surface)',
  color: 'var(--text-primary)',
  fontSize: 12.5,
  fontWeight: 500,
  cursor: 'pointer',
  flexShrink: 0,
};

export function buildIdleReleaseSelectOptions(
  field: IdleReleaseFieldConfig,
  currentValue: number,
): readonly IdleReleaseSelectOption[] {
  if (field.options.some((opt) => opt.value === currentValue)) {
    return field.options;
  }
  const customOpt: IdleReleaseSelectOption = {
    value: currentValue,
    label: `${currentValue}${field.customSuffix}`,
  };
  return [customOpt, ...field.options];
}

function IdleReleaseFieldRow({
  field,
  value,
  disabled,
  onSelect,
}: {
  readonly field: IdleReleaseFieldConfig;
  readonly value: number;
  readonly disabled?: boolean;
  readonly onSelect: (nextValue: number) => void;
}) {
  const Icon = FIELD_ICONS[field.key];
  const options = buildIdleReleaseSelectOptions(field, value);

  return (
    <label className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Icon size={15} />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">{field.title}</span>
          <span className="mbot-shortcut-row__desc">{field.desc}</span>
        </div>
      </div>
      <select
        style={SELECT_STYLE}
        aria-label={field.title}
        value={String(value)}
        disabled={disabled}
        onChange={(ev) => onSelect(Number(ev.target.value))}
      >
        {options.map((opt) => (
          <option key={opt.value} value={String(opt.value)}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export interface IdleReleaseSettingsCardProps {
  readonly idleRelease: IdleReleaseSettings;
  readonly disabled?: boolean;
  readonly embedded?: boolean;
  readonly onUpdate: (patch: Partial<IdleReleaseSettings>) => void;
}

export function IdleReleaseSettingsCard({
  idleRelease,
  disabled,
  embedded = false,
  onUpdate,
}: IdleReleaseSettingsCardProps) {
  const { t } = useTranslation('settings');
  const rows = (
    <div className="mbot-shortcut-rows">
      {IDLE_RELEASE_FIELDS.map((field) => (
        <IdleReleaseFieldRow
          key={field.key}
          field={field}
          value={idleRelease[field.key]}
          disabled={disabled}
          onSelect={(nextValue) => onUpdate({ [field.key]: nextValue })}
        />
      ))}
    </div>
  );

  if (embedded) return rows;

  return (
    <section className="mbot-settings-card" aria-label={t('idleRelease.ariaLabel')}>
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{t('idleRelease.title')}</h3>
          <p className="mbot-settings-card__desc">{t('idleRelease.desc')}</p>
        </div>
      </div>
      {rows}
    </section>
  );
}
