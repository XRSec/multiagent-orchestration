/**
 * Purpose: General & Runtime Environment tab inside SettingsView (defaultCwd, defaultHarness, dual 4-tier default permissions, and sidebarShortcuts).
 * Context: Persists workbench preferences via daemonStore.saveSettings while keeping runtime supervision in DaemonSettingsSection.
 * Exports/Usage: Export GeneralSettingsSection from './GeneralSettingsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../model-selector/index.ts.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Blocks, Check, Clock, Download, ExternalLink, Folder, Globe, Terminal, Zap, type LucideIcon } from 'lucide-react';
import { Badge, Button, Input, Switch } from '../../components/ui/index.ts';
import { getUiLocale, resolveEffectiveLocale, setUiLocale, subscribeUiLocale } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { isRemoteServerActive } from '../../store/serverProfilesStore.ts';
import type { ContextRollover } from '../../types/settings.ts';
import type { HarnessId, PermissionMode, SidebarShortcutsConfig, UiLocale } from '../../types/index.ts';
import { resolveShareableBaseUrl } from '../../utils/deepLinks.ts';
import { DEFAULT_DESKTOP_DAEMON_URL, isTauriDesktopRuntime, openExternalUrl } from '../../utils/desktopBridge.ts';
import { harvestWorkspaceOptions } from '../home/homeModel.ts';
import { PERMISSION_MODE_ICONS, PERMISSION_MODE_META, PERMISSION_MODE_ORDER } from '../model-selector/index.ts';
import { isClaudeHarnessAvailable } from './providerAvailability.ts';
import { NotificationSettingsCard } from './NotificationSettingsCard.tsx';
import { ThemeStyleSettingsCard } from './ThemeStyleSettingsCard.tsx';

interface RadioPillOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly icon?: LucideIcon;
  readonly tag?: string;
  readonly warn?: boolean;
  readonly hint: string;
}

function buildHarnessOptions(t: ReturnType<typeof useTranslation<'settings'>>['t']): Record<HarnessId, RadioPillOption<HarnessId>> {
  return {
    agy: {
      value: 'agy',
      label: 'Antigravity',
      icon: Zap,
      tag: t('general.harness.agyTag'),
      hint: t('general.harness.agyHint'),
    },
    'claude-code': {
      value: 'claude-code',
      label: 'Claude Code',
      icon: Terminal,
      tag: t('general.harness.claudeTag'),
      hint: t('general.harness.claudeHint'),
    },
  };
}

function buildPermissionOptions(): readonly RadioPillOption<PermissionMode>[] {
  return PERMISSION_MODE_ORDER.map((mode) => ({
    value: mode,
    label: PERMISSION_MODE_META[mode].label,
    icon: PERMISSION_MODE_ICONS[mode],
    warn: mode === 'bypass',
    hint: PERMISSION_MODE_META[mode].hint,
  }));
}

function CompactRadioPillBar<T extends string>({
  options,
  value,
  ariaLabel,
  disabled = false,
  onSelect,
}: {
  options: readonly RadioPillOption<T>[];
  value: T;
  ariaLabel: string;
  disabled?: boolean;
  onSelect: (next: T) => void;
}) {
  const activeOption = options.find((opt) => opt.value === value) ?? options[0];
  return (
    <div className="mbot-compact-choice">
      <div className="mbot-option-bar" role="radiogroup" aria-label={ariaLabel}>
        {options.map((opt) => {
          const selected = opt.value === value;
          const Icon = opt.icon;
          const cls = `mbot-option-pill${selected ? ' mbot-option-pill--active' : ''}${opt.warn ? ' mbot-option-pill--warn' : ''}`;
          return (
            <button key={opt.value} type="button" role="radio" aria-checked={selected} disabled={disabled} className={cls} onClick={() => onSelect(opt.value)}>
              {Icon ? <Icon size={13} aria-hidden="true" /> : null}
              <span>{opt.label}</span>
              {opt.tag ? <span className="mbot-option-pill__tag">{opt.tag}</span> : null}
            </button>
          );
        })}
      </div>
      {activeOption ? <p className="mbot-option-active-hint">{activeOption.hint}</p> : null}
    </div>
  );
}

function QuickWorkspaceChips({
  quickPaths,
  onPick,
}: {
  quickPaths: ReadonlyArray<{ cwd: string; basename: string }>;
  onPick: (cwd: string) => void;
}) {
  const { t } = useTranslation('settings');
  if (quickPaths.length === 0) return null;
  return (
    <div className="mbot-settings-quick-cwds">
      <span className="mbot-settings-quick-cwds__label">{t('general.workspace.recentLabel')}</span>
      {quickPaths.map((opt) => (
        <button key={opt.cwd} type="button" className="mbot-settings-cwd-chip" onClick={() => onPick(opt.cwd)}>
          <span>{opt.basename}</span>
        </button>
      ))}
    </div>
  );
}

function DefaultWorkspaceCard({
  defaultCwd,
  saving,
  onSaveCwd,
}: {
  defaultCwd: string;
  saving: boolean;
  onSaveCwd: (nextCwd: string) => void;
}) {
  const { t } = useTranslation('settings');
  const conversations = useDaemonStore((s) => s.conversations);
  const importScan = useDaemonStore((s) => s.importScan);
  const [cwdDraft, setCwdDraft] = useState(defaultCwd);
  const [justSaved, setJustSaved] = useState(false);

  useEffect(() => { setCwdDraft(defaultCwd); }, [defaultCwd]);
  const quickPaths = useMemo(
    () => harvestWorkspaceOptions(conversations, importScan, '').filter((o) => o.cwd !== '.').slice(0, 4),
    [conversations, importScan],
  );
  const commitCwd = (next: string): void => {
    onSaveCwd(next);
    setJustSaved(true);
    window.setTimeout(() => setJustSaved(false), 1800);
  };

  return (
    <section className="mbot-settings-card" aria-label={t('general.workspace.ariaLabel')}>
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{t('general.workspace.title')}</h3>
          <p className="mbot-settings-card__desc">{t('general.workspace.desc')}</p>
        </div>
        {justSaved ? <Badge tone="ok" size="xs"><Check size={11} /><span>{t('general.workspace.savedBadge')}</span></Badge> : null}
      </div>
      <form className="mbot-settings-cwd-form" onSubmit={(ev) => { ev.preventDefault(); commitCwd(cwdDraft.trim()); }}>
        <Input size="md" value={cwdDraft} leading={<Folder size={14} style={{ color: 'var(--text-tertiary)' }} />} onChange={(e) => setCwdDraft(e.target.value)} placeholder={t('general.workspace.placeholder')} aria-label={t('general.workspace.inputAriaLabel')} />
        <Button type="submit" variant="cta" size="md" loading={saving} disabled={cwdDraft.trim() === defaultCwd}>{t('general.workspace.saveButton')}</Button>
      </form>
      <QuickWorkspaceChips quickPaths={quickPaths} onPick={(cwd) => { setCwdDraft(cwd); commitCwd(cwd); }} />
    </section>
  );
}

function DefaultHarnessChoiceCard({
  defaultHarness,
  claudeAvailable,
  disabled,
  onSelectHarness,
}: {
  defaultHarness: HarnessId;
  claudeAvailable: boolean;
  disabled: boolean;
  onSelectHarness: (h: HarnessId) => void;
}) {
  const { t } = useTranslation('settings');
  const harnessOptions = buildHarnessOptions(t);
  const showClaudeChoice = claudeAvailable || defaultHarness === 'claude-code';
  const options = showClaudeChoice ? [harnessOptions.agy, harnessOptions['claude-code']] : [harnessOptions.agy];
  return (
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label={t('general.harness.ariaLabel')}>
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{t('general.harness.title')}</h3>
          <p className="mbot-settings-card__desc">{t('general.harness.desc')}</p>
        </div>
      </div>
      <CompactRadioPillBar options={options} value={defaultHarness} ariaLabel={t('general.harness.ariaLabel')} disabled={disabled} onSelect={onSelectHarness} />
    </section>
  );
}

function DefaultPermissionModeCard({
  title,
  desc,
  ariaLabel,
  value,
  disabled,
  onSelect,
}: {
  title: string;
  desc: string;
  ariaLabel: string;
  value: PermissionMode;
  disabled: boolean;
  onSelect: (mode: PermissionMode) => void;
}) {
  const permissionOptions = buildPermissionOptions();
  return (
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label={ariaLabel}>
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{title}</h3>
          <p className="mbot-settings-card__desc">{desc}</p>
        </div>
        <Badge tone={value === 'bypass' ? 'warn' : 'neutral'} size="xs">
          {PERMISSION_MODE_META[value].short}
        </Badge>
      </div>
      <CompactRadioPillBar options={permissionOptions} value={value} ariaLabel={ariaLabel} disabled={disabled} onSelect={onSelect} />
    </section>
  );
}

function DualDefaultPermissionsGrid(props: {
  defaultTaskPermissionMode: PermissionMode;
  defaultPartnerPermissionMode: PermissionMode;
  disabled: boolean;
  onSelectTaskPermission: (m: PermissionMode) => void;
  onSelectPartnerPermission: (m: PermissionMode) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-settings-dual-grid">
      <DefaultPermissionModeCard
        title={t('general.permissions.taskTitle')}
        desc={t('general.permissions.taskDesc')}
        ariaLabel={t('general.permissions.taskTitle')}
        value={props.defaultTaskPermissionMode}
        disabled={props.disabled}
        onSelect={props.onSelectTaskPermission}
      />
      <DefaultPermissionModeCard
        title={t('general.permissions.partnerTitle')}
        desc={t('general.permissions.partnerDesc')}
        ariaLabel={t('general.permissions.partnerTitle')}
        value={props.defaultPartnerPermissionMode}
        disabled={props.disabled}
        onSelect={props.onSelectPartnerPermission}
      />
    </div>
  );
}

function ClaudeRolloverCard(props: {
  value: ContextRollover['claudeProfile']; disabled: boolean; onSelect: (value: ContextRollover['claudeProfile']) => void;
}) {
  const { t } = useTranslation('settings');
  const title = t('general.rollover.title');
  const hint = t('general.rollover.hint');
  return (
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label={title}>
      <h3 className="mbot-settings-card__title">{title}</h3>
      <CompactRadioPillBar {...props} ariaLabel={title} options={[
        { value: 'compact', label: t('general.rollover.compact'), hint },
        { value: 'balanced', label: t('general.rollover.balanced'), hint },
        { value: 'extended', label: t('general.rollover.extended'), hint },
      ]} />
    </section>
  );
}

function SidebarShortcutsCard({
  shortcuts,
  onToggle,
}: {
  shortcuts: SidebarShortcutsConfig;
  onToggle: (key: keyof SidebarShortcutsConfig, next: boolean) => void;
}) {
  const { t } = useTranslation('settings');
  const items: ReadonlyArray<{ key: keyof SidebarShortcutsConfig; icon: typeof Blocks; title: string; desc: string }> = [
    { key: 'partners', icon: Blocks, title: t('general.shortcuts.partnersTitle'), desc: t('general.shortcuts.partnersDesc') },
    { key: 'importSession', icon: Download, title: t('general.shortcuts.importSessionTitle'), desc: t('general.shortcuts.importSessionDesc') },
    { key: 'routines', icon: Clock, title: t('general.shortcuts.routinesTitle'), desc: t('general.shortcuts.routinesDesc') },
  ];

  return (
    <section className="mbot-settings-card" aria-label={t('general.shortcuts.ariaLabel')}>
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{t('general.shortcuts.title')}</h3>
          <p className="mbot-settings-card__desc">{t('general.shortcuts.desc')}</p>
        </div>
      </div>
      <div className="mbot-shortcut-rows">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <label key={item.key} className="mbot-shortcut-row">
              <div className="mbot-shortcut-row__left">
                <span className="mbot-shortcut-row__icon"><Icon size={15} /></span>
                <div className="mbot-shortcut-row__text">
                  <span className="mbot-shortcut-row__title">{item.title}</span>
                  <span className="mbot-shortcut-row__desc">{item.desc}</span>
                </div>
              </div>
              <Switch
                checked={shortcuts[item.key]}
                aria-label={item.title}
                onCheckedChange={(next) => onToggle(item.key, next)}
              />
            </label>
          );
        })}
      </div>
    </section>
  );
}

export interface GeneralSettingsSectionProps {
  readonly showDesktopWebLaunch?: boolean;
  readonly onOpenWebUrl?: (url: string) => void;
}

function DesktopWebUiLaunchCard({ onOpenWebUrl }: { readonly onOpenWebUrl?: (url: string) => void }) {
  const { t } = useTranslation('settings');
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const remoteAccess = useDaemonStore((s) => s.settings.remoteAccess);
  const connectionMode = isRemoteServerActive() || remoteAccess.connectionMode === 'remote' ? 'remote' : 'local';
  const resolved = resolveShareableBaseUrl({
    connectionMode,
    publicBaseUrl: remoteAccess.publicBaseUrl,
    daemonBaseUrl,
    isDesktopRuntime: true,
  });
  const webUrl = resolved && resolved !== '/' ? resolved : `${DEFAULT_DESKTOP_DAEMON_URL}/`;
  const handleOpen = () => (onOpenWebUrl ? onOpenWebUrl(webUrl) : void openExternalUrl(webUrl));

  return (
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label={t('general.desktopWeb.ariaLabel')} data-testid="general-web-ui-launch-card">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{t('general.desktopWeb.title')}</h3>
          <p className="mbot-settings-card__desc">{t('general.desktopWeb.desc', { webUrl })}</p>
        </div>
        <Button type="button" variant="secondary" size="sm" data-testid="general-open-web-ui-btn" onClick={handleOpen}>
          <ExternalLink size={13} aria-hidden="true" />
          <span>{t('general.desktopWeb.openBtn')}</span>
        </Button>
      </div>
    </section>
  );
}

function buildLocaleOptions(
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
  effectiveLocale: string,
): ReadonlyArray<{ value: UiLocale; label: string; hint: string }> {
  return [
    { value: 'system', label: t('general.language.options.system.label'), hint: t('general.language.options.system.hint', { effectiveLocale }) },
    { value: 'zh-CN', label: t('general.language.options.zh-CN.label'), hint: t('general.language.options.zh-CN.hint') },
    { value: 'en-US', label: t('general.language.options.en-US.label'), hint: t('general.language.options.en-US.hint') },
  ];
}

function LanguageSettingsCard({ disabled, onSelectLocale }: { disabled: boolean; onSelectLocale: (next: UiLocale) => void }) {
  const { t } = useTranslation('settings');
  const currentLocale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale);
  const options = buildLocaleOptions(t, resolveEffectiveLocale(currentLocale));
  const activeOption = options.find((opt) => opt.value === currentLocale) ?? options[0];

  return (
    <section className="mbot-settings-card" aria-label={t('general.language.ariaLabel')} data-testid="general-language-card">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">{t('general.language.title')}</h3>
          <p className="mbot-settings-card__desc">{t('general.language.desc')}</p>
        </div>
        <Badge tone="neutral" size="xs">{t('general.language.badge', { localeLabel: activeOption.label })}</Badge>
      </div>
      <div className="mbot-compact-choice">
        <div className="mbot-option-bar" role="radiogroup" aria-label={t('general.language.ariaLabel')}>
          {options.map((opt) => {
            const selected = opt.value === currentLocale;
            const cls = `mbot-option-pill${selected ? ' mbot-option-pill--active' : ''}`;
            return (
              <button key={opt.value} type="button" role="radio" aria-checked={selected} disabled={disabled} data-testid={`locale-option-${opt.value}`} className={cls} onClick={() => { setUiLocale(opt.value); onSelectLocale(opt.value); }}>
                <Globe size={13} aria-hidden="true" />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
        <p className="mbot-settings-card__desc">{activeOption.hint}</p>
      </div>
    </section>
  );
}

export function GeneralSettingsSection({ showDesktopWebLaunch, onOpenWebUrl }: GeneralSettingsSectionProps) {
  const { t } = useTranslation('settings');
  const settings = useDaemonStore((s) => s.settings);
  const settingsSaving = useDaemonStore((s) => s.settingsSaving);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const claudeAvailable = isClaudeHarnessAvailable(claudeProviders, activeClaudeProviderId);
  const showLaunch = showDesktopWebLaunch ?? isTauriDesktopRuntime();
  const [saveError, setSaveError] = useState<string | null>(null);

  const persistPatch = async (patch: Parameters<typeof daemonStore.saveSettings>[0]): Promise<void> => {
    setSaveError(null);
    try {
      await daemonStore.saveSettings(patch);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('general.saveErrorFallback'));
    }
  };

  return (
    <div className="mbot-settings-stack">
      <header className="mbot-settings-page-head">
        <h2 className="mbot-settings-page-head__title">{t('general.title')}</h2>
        <p className="mbot-settings-page-head__desc">{t('general.desc')}</p>
      </header>
      {saveError ? <div className="mbot-sidebar-error" role="alert">{saveError}</div> : null}

      <ThemeStyleSettingsCard />
      <LanguageSettingsCard disabled={settingsSaving} onSelectLocale={(locale) => void persistPatch({ locale })} />
      <DefaultWorkspaceCard defaultCwd={settings.defaultCwd} saving={settingsSaving} onSaveCwd={(cwd) => void persistPatch({ defaultCwd: cwd })} />
      <DualDefaultPermissionsGrid
        defaultTaskPermissionMode={settings.defaultTaskPermissionMode}
        defaultPartnerPermissionMode={settings.defaultPartnerPermissionMode}
        disabled={settingsSaving}
        onSelectTaskPermission={(defaultTaskPermissionMode) => void persistPatch({ defaultTaskPermissionMode })}
        onSelectPartnerPermission={(defaultPartnerPermissionMode) => void persistPatch({ defaultPartnerPermissionMode })}
      />
      <DefaultHarnessChoiceCard defaultHarness={settings.defaultHarness} claudeAvailable={claudeAvailable} disabled={settingsSaving} onSelectHarness={(defaultHarness) => void persistPatch({ defaultHarness })} />
      <ClaudeRolloverCard value={settings.contextRollover?.claudeProfile ?? 'balanced'} disabled={settingsSaving}
        onSelect={(claudeProfile) => void persistPatch({ contextRollover: { claudeProfile } })} />
      <SidebarShortcutsCard shortcuts={settings.sidebarShortcuts} onToggle={(key, next) => void persistPatch({ sidebarShortcuts: { [key]: next } })} />
      <NotificationSettingsCard />
      {showLaunch ? <DesktopWebUiLaunchCard onOpenWebUrl={onOpenWebUrl} /> : null}
    </div>
  );
}
