/**
 * Purpose: Appearance & Theme Style settings card mounted at the top of GeneralSettingsSection.
 * Context: Provides instant switching between Cindy Warm Ivory / AGY Onyx presets and Light / Dark color modes.
 * Exports/Usage: Export ThemeStyleSettingsCard from './ThemeStyleSettingsCard.tsx'.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../store/daemonStore.ts, ../../store/themeStyle.ts.
 */
import { useTranslation } from 'react-i18next';
import { Layers, Moon, Sparkles, Sun, type LucideIcon } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { setThemeStyle, useThemeStyle, type ThemeStyle } from '../../store/themeStyle.ts';
import type { ThemeMode } from '../../types/index.ts';

interface AppearanceOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly hint: string;
  readonly icon: LucideIcon;
  readonly testId: string;
}

type SettingsT = ReturnType<typeof useTranslation<'settings'>>['t'];

function buildStyleOptions(t: SettingsT): ReadonlyArray<AppearanceOption<ThemeStyle>> {
  return [
    {
      value: 'cindy',
      label: t('general.appearance.styles.cindy.label'),
      hint: t('general.appearance.styles.cindy.hint'),
      icon: Sparkles,
      testId: 'theme-style-option-cindy',
    },
    {
      value: 'onyx',
      label: t('general.appearance.styles.onyx.label'),
      hint: t('general.appearance.styles.onyx.hint'),
      icon: Layers,
      testId: 'theme-style-option-onyx',
    },
  ];
}

function buildModeOptions(t: SettingsT): ReadonlyArray<AppearanceOption<ThemeMode>> {
  return [
    {
      value: 'light',
      label: t('general.appearance.modes.light.label'),
      hint: t('general.appearance.modes.light.hint'),
      icon: Sun,
      testId: 'color-mode-option-light',
    },
    {
      value: 'dark',
      label: t('general.appearance.modes.dark.label'),
      hint: t('general.appearance.modes.dark.hint'),
      icon: Moon,
      testId: 'color-mode-option-dark',
    },
  ];
}

function AppearancePillGroup<T extends string>({
  label,
  ariaLabel,
  options,
  value,
  onSelect,
}: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly options: ReadonlyArray<AppearanceOption<T>>;
  readonly value: T;
  readonly onSelect: (next: T) => void;
}) {
  const activeOption = options.find((opt) => opt.value === value) ?? options[0];
  return (
    <div className="mbot-compact-choice">
      <p className="mbot-settings-card__desc" style={{ margin: 0, fontWeight: 500, color: 'var(--text-primary)' }}>{label}</p>
      <div className="mbot-option-bar" role="radiogroup" aria-label={ariaLabel}>
        {options.map((opt) => {
          const selected = opt.value === value;
          const Icon = opt.icon;
          const cls = `mbot-option-pill${selected ? ' mbot-option-pill--active' : ''}`;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              data-testid={opt.testId}
              className={cls}
              onClick={() => onSelect(opt.value)}
            >
              <Icon size={13} aria-hidden="true" />
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
      {activeOption ? <p className="mbot-settings-card__desc">{activeOption.hint}</p> : null}
    </div>
  );
}

export function ThemeStyleSettingsCard() {
  const { t } = useTranslation('settings');
  const themeStyle = useThemeStyle();
  const colorMode = useDaemonStore((s) => s.theme);

  return (
    <section className="mbot-settings-card" aria-label={t('general.appearance.ariaLabel')} data-testid="general-appearance-card">
      <div>
        <h3 className="mbot-settings-card__title">{t('general.appearance.title')}</h3>
        <p className="mbot-settings-card__desc">{t('general.appearance.desc')}</p>
      </div>
      <AppearancePillGroup
        label={t('general.appearance.styleLabel')}
        ariaLabel={t('general.appearance.styleAriaLabel')}
        options={buildStyleOptions(t)}
        value={themeStyle}
        onSelect={(next) => { setThemeStyle(next); }}
      />
      <AppearancePillGroup
        label={t('general.appearance.modeLabel')}
        ariaLabel={t('general.appearance.modeAriaLabel')}
        options={buildModeOptions(t)}
        value={colorMode}
        onSelect={(next) => daemonStore.setTheme(next)}
      />
    </section>
  );
}
