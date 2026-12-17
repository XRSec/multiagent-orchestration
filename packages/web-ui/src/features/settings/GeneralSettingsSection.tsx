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
import type { HarnessId, PermissionMode, SidebarShortcutsConfig, UiLocale } from '../../types/index.ts';
import { resolveShareableBaseUrl } from '../../utils/deepLinks.ts';
import { DEFAULT_DESKTOP_DAEMON_URL, isTauriDesktopRuntime, openExternalUrl } from '../../utils/desktopBridge.ts';
import { harvestWorkspaceOptions } from '../home/homeModel.ts';
import { PERMISSION_MODE_ICONS, PERMISSION_MODE_META, PERMISSION_MODE_ORDER } from '../model-selector/index.ts';
import { isClaudeHarnessAvailable } from './providerAvailability.ts';
import { NotificationSettingsCard } from './NotificationSettingsCard.tsx';

interface RadioPillOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly icon?: LucideIcon;
  readonly tag?: string;
  readonly warn?: boolean;
  readonly hint: string;
}

const HARNESS_OPTIONS: Record<HarnessId, RadioPillOption<HarnessId>> = {
  agy: {
    value: 'agy',
    label: 'Antigravity',
    icon: Zap,
    tag: '推荐',
    hint: '支持多智能体子代理 DAG、原生流式思考轨迹与会话热接力。',
  },
  'claude-code': {
    value: 'claude-code',
    label: 'Claude Code',
    icon: Terminal,
    tag: 'CLI',
    hint: '调用本机 Claude Code CLI 工具链执行仓库级检索与补丁编写。',
  },
};

const PERMISSION_OPTIONS: readonly RadioPillOption<PermissionMode>[] = PERMISSION_MODE_ORDER.map((mode) => ({
  value: mode,
  label: PERMISSION_MODE_META[mode].label,
  icon: PERMISSION_MODE_ICONS[mode],
  warn: mode === 'bypass',
  hint: PERMISSION_MODE_META[mode].hint,
}));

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
  if (quickPaths.length === 0) return null;
  return (
    <div className="mbot-settings-quick-cwds">
      <span className="mbot-settings-quick-cwds__label">最近仓库：</span>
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
    <section className="mbot-settings-card" aria-label="默认工作目录配置">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">默认工作目录 (defaultCwd)</h3>
          <p className="mbot-settings-card__desc">新建私聊或群聊协作时默认挂载的本地仓库路径；留空则自动沿用最近活跃会话目录。</p>
        </div>
        {justSaved ? <Badge tone="ok" size="xs"><Check size={11} /><span>已保存</span></Badge> : null}
      </div>
      <form className="mbot-settings-cwd-form" onSubmit={(ev) => { ev.preventDefault(); commitCwd(cwdDraft.trim()); }}>
        <Input size="md" value={cwdDraft} leading={<Folder size={14} style={{ color: 'var(--text-tertiary)' }} />} onChange={(e) => setCwdDraft(e.target.value)} placeholder="例如 ~/workspace/my-repo（留空自动推断）" aria-label="默认工作目录路径" />
        <Button type="submit" variant="cta" size="md" loading={saving} disabled={cwdDraft.trim() === defaultCwd}>保存目录</Button>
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
  const showClaudeChoice = claudeAvailable || defaultHarness === 'claude-code';
  const options = showClaudeChoice ? [HARNESS_OPTIONS.agy, HARNESS_OPTIONS['claude-code']] : [HARNESS_OPTIONS.agy];
  return (
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label="默认执行引擎">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">默认执行引擎</h3>
          <p className="mbot-settings-card__desc">新建会话与创建伙伴时的首选底层代理运行时。</p>
        </div>
      </div>
      <CompactRadioPillBar options={options} value={defaultHarness} ariaLabel="默认执行引擎" disabled={disabled} onSelect={onSelectHarness} />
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
      <CompactRadioPillBar options={PERMISSION_OPTIONS} value={value} ariaLabel={ariaLabel} disabled={disabled} onSelect={onSelect} />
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
  return (
    <div className="mbot-settings-dual-grid">
      <DefaultPermissionModeCard
        title="新任务默认权限"
        desc="在主页发起新会话时默认采用的工具审批门禁。"
        ariaLabel="新任务默认权限"
        value={props.defaultTaskPermissionMode}
        disabled={props.disabled}
        onSelect={props.onSelectTaskPermission}
      />
      <DefaultPermissionModeCard
        title="新伙伴默认权限"
        desc="新建自定义伙伴时自动继承的默认权限档位。"
        ariaLabel="新伙伴默认权限"
        value={props.defaultPartnerPermissionMode}
        disabled={props.disabled}
        onSelect={props.onSelectPartnerPermission}
      />
    </div>
  );
}

function SidebarShortcutsCard({
  shortcuts,
  onToggle,
}: {
  shortcuts: SidebarShortcutsConfig;
  onToggle: (key: keyof SidebarShortcutsConfig, next: boolean) => void;
}) {
  const items: ReadonlyArray<{ key: keyof SidebarShortcutsConfig; icon: typeof Blocks; title: string; desc: string }> = [
    { key: 'partners', icon: Blocks, title: '在主侧栏显示「伙伴管理」', desc: '在左侧导航顶部保留伙伴列表快捷入口，点击直达伙伴视图' },
    { key: 'importSession', icon: Download, title: '在主侧栏显示「导入会话」', desc: '在左侧导航顶部显示外部会话弹窗入口及未导入数量角标' },
    { key: 'routines', icon: Clock, title: '在主侧栏显示「定时任务」', desc: '在左侧导航顶部显示周期自动化调度工作台入口' },
  ];

  return (
    <section className="mbot-settings-card" aria-label="主侧栏快捷入口显隐">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">主界面侧栏快捷入口</h3>
          <p className="mbot-settings-card__desc">默认仅保留「新建对话」与「搜索」以保持极简；开启后可将低频入口重新固定回侧栏顶部。</p>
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
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label="网页版入口" data-testid="general-web-ui-launch-card">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">在浏览器中打开网页版</h3>
          <p className="mbot-settings-card__desc">使用系统默认浏览器打开当前 MBot 控制台（{webUrl}）。</p>
        </div>
        <Button type="button" variant="secondary" size="sm" data-testid="general-open-web-ui-btn" onClick={handleOpen}>
          <ExternalLink size={13} aria-hidden="true" />
          <span>打开网页版</span>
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
      setSaveError(err instanceof Error ? err.message : '保存设置失败。');
    }
  };

  return (
    <div className="mbot-settings-stack">
      <header className="mbot-settings-page-head">
        <h2 className="mbot-settings-page-head__title">通用与运行环境</h2>
        <p className="mbot-settings-page-head__desc">管理工作台默认目录、底层引擎、工具权限门禁与侧栏快捷入口。</p>
      </header>
      {saveError ? <div className="mbot-sidebar-error" role="alert">{saveError}</div> : null}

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
      <SidebarShortcutsCard shortcuts={settings.sidebarShortcuts} onToggle={(key, next) => void persistPatch({ sidebarShortcuts: { [key]: next } })} />
      <NotificationSettingsCard />
      {showLaunch ? <DesktopWebUiLaunchCard onOpenWebUrl={onOpenWebUrl} /> : null}
    </div>
  );
}
