/**
 * Purpose: Unified 72px Cindy-aligned ProviderDetailHeaderShell component, canonical menu builder, and URL subtitle sanitizer.
 * Context: Reused by AntigravityDetailPane, CustomProviderDetailPane, and AgyApiProviderDetailPane inside Settings -> Model Providers.
 * Exports/Usage: Export ProviderDetailHeaderShell, buildCanonicalProviderMenuItems, sanitizeProviderSubtitleUrl, and header contract types.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./providerDetailHeader.css.
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, type BadgeTone, type ButtonVariant } from '../../components/ui/index.ts';
import './providerDetailHeader.css';

export interface ProviderDetailHeaderMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly variant?: 'default' | 'danger';
  readonly dividerBefore?: boolean;
}

export interface ProviderDetailHeaderCanonicalActions {
  readonly onRename?: () => void;
  readonly renameDisabled?: boolean;
  readonly onEditSettings?: () => void;
  readonly editSettingsDisabled?: boolean;
  readonly onToggleEnabled?: () => void;
  readonly isEnabled?: boolean;
  readonly toggleDisabled?: boolean;
  readonly onDelete?: () => void;
  readonly deleteDisabled?: boolean;
  readonly customMenuItems?: readonly ProviderDetailHeaderMenuItem[];
}

export interface ProviderDetailHeaderShellProps {
  readonly avatar: ReactNode;
  readonly name: string;
  readonly accessBadge: string;
  readonly extraBadges?: readonly { readonly label: string; readonly tone?: 'neutral' | 'success' | 'warning' | 'muted' }[];
  readonly subtitle?: string | null;
  readonly statusBadge?: { readonly label: string; readonly tone: 'connected' | 'disconnected' | 'warning' | 'disabled' };
  readonly primaryAction?: {
    readonly label: string;
    readonly variant?: 'primary' | 'secondary' | 'ghost';
    readonly disabled?: boolean;
    readonly loading?: boolean;
    readonly onClick: () => void;
  };
  readonly overflowItems?: readonly ProviderDetailHeaderMenuItem[];
  readonly noticeSlot?: ReactNode;
  readonly testId?: string;
}

const EXTRA_TONE_MAP: Record<'neutral' | 'success' | 'warning' | 'muted', BadgeTone> = {
  neutral: 'neutral', success: 'ok', warning: 'warn', muted: 'outline',
};
const STATUS_TONE_MAP: Record<'connected' | 'disconnected' | 'warning' | 'disabled', BadgeTone> = {
  connected: 'ok', disconnected: 'danger', warning: 'warn', disabled: 'neutral',
};
const PRIMARY_VARIANT_MAP: Record<'primary' | 'secondary' | 'ghost', ButtonVariant> = {
  primary: 'cta', secondary: 'secondary', ghost: 'ghost',
};
const MENU_STEP_MAP: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1 };

export function buildCanonicalProviderMenuItems(actions: ProviderDetailHeaderCanonicalActions): ProviderDetailHeaderMenuItem[] {
  const items: ProviderDetailHeaderMenuItem[] = [];
  if (actions.onRename) items.push({ id: 'rename', label: i18n.t('providers:common.actions.rename'), onSelect: actions.onRename, disabled: actions.renameDisabled });
  if (actions.onEditSettings) items.push({ id: 'edit-settings', label: i18n.t('providers:common.actions.editSettings'), onSelect: actions.onEditSettings, disabled: actions.editSettingsDisabled });
  if (actions.onToggleEnabled) {
    items.push({ id: 'toggle-enabled', label: actions.isEnabled ? i18n.t('providers:common.actions.disable') : i18n.t('providers:common.actions.enable'), onSelect: actions.onToggleEnabled, disabled: actions.toggleDisabled });
  }
  if (actions.customMenuItems?.length) items.push(...actions.customMenuItems);
  if (actions.onDelete) {
    items.push({ id: 'delete', label: i18n.t('providers:common.actions.deleteConnection'), onSelect: actions.onDelete, disabled: actions.deleteDisabled, variant: 'danger', dividerBefore: items.length > 0 });
  }
  return items;
}

export function sanitizeProviderSubtitleUrl(rawUrl?: string | null): string | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function useHeaderMenuDismiss(open: boolean, wrapRef: RefObject<HTMLElement | null>, onEscape: () => void, onOutside: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onEscape(); };
    const onPointerDown = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) onOutside(); };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, wrapRef, onEscape, onOutside]);
}

function focusMenuItemByStep(menuEl: HTMLElement | null, key: string): void {
  if (!menuEl) return;
  const items = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
  if (items.length === 0) return;
  const delta = MENU_STEP_MAP[key];
  if (delta) {
    const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    const fallbackIdx = delta > 0 ? 0 : items.length - 1;
    items[activeIdx < 0 ? fallbackIdx : (activeIdx + delta + items.length) % items.length]?.focus();
    return;
  }
  if (key === 'Home') items[0]?.focus();
  if (key === 'End') items[items.length - 1]?.focus();
}

function ProviderHeaderOverflowMenu({ items, providerName }: { readonly items: readonly ProviderDetailHeaderMenuItem[]; readonly providerName: string }) {
  const { t } = useTranslation('providers');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useHeaderMenuDismiss(open, wrapRef, () => { setOpen(false); triggerRef.current?.focus(); }, () => setOpen(false));
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key in MENU_STEP_MAP || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusMenuItemByStep(menuRef.current, event.key);
    }
  };

  return (
    <div ref={wrapRef} className="mbot-pdh-more-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`mbot-pdh-more-btn${open ? ' mbot-pdh-more-btn--open' : ''}`}
        aria-label={t('headerShell.moreActionsAria', { name: providerName })}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open ? (
        <div ref={menuRef} className="mbot-pdh-menu" role="menu" aria-label={t('headerShell.actionsMenuAria', { name: providerName })} onKeyDown={onMenuKeyDown}>
          {items.map((item) => (
            <div key={item.id}>
              {item.dividerBefore ? <div className="mbot-pdh-menu__divider" role="separator" /> : null}
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                className={`mbot-pdh-menu__item${item.variant === 'danger' ? ' mbot-pdh-menu__item--danger' : ''}`}
                onClick={() => { setOpen(false); item.onSelect(); }}
              >
                {item.icon ? <span className="mbot-pdh-menu__icon" aria-hidden="true">{item.icon}</span> : null}
                <span>{item.label}</span>
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ProviderHeaderActions(props: {
  readonly providerName: string;
  readonly statusBadge?: ProviderDetailHeaderShellProps['statusBadge'];
  readonly primaryAction?: ProviderDetailHeaderShellProps['primaryAction'];
  readonly overflowItems?: readonly ProviderDetailHeaderMenuItem[];
}) {
  const { providerName, statusBadge, primaryAction, overflowItems } = props;
  const hasOverflow = Boolean(overflowItems?.length);
  if (!statusBadge && !primaryAction && !hasOverflow) return null;
  return (
    <div className="mbot-pdh__actions">
      {statusBadge ? <Badge tone={STATUS_TONE_MAP[statusBadge.tone]} size="xs" className="mbot-pdh__status">{statusBadge.label}</Badge> : null}
      {primaryAction ? (
        <Button
          type="button"
          size="md"
          variant={PRIMARY_VARIANT_MAP[primaryAction.variant ?? 'primary']}
          disabled={primaryAction.disabled}
          loading={primaryAction.loading}
          className="mbot-pdh__primary-btn"
          onClick={primaryAction.onClick}
        >
          {primaryAction.label}
        </Button>
      ) : null}
      {hasOverflow ? <ProviderHeaderOverflowMenu items={overflowItems!} providerName={providerName} /> : null}
    </div>
  );
}

export function ProviderDetailHeaderShell(props: ProviderDetailHeaderShellProps) {
  const { avatar, name, accessBadge, extraBadges, subtitle, statusBadge, primaryAction, overflowItems, noticeSlot, testId } = props;
  return (
    <header className="mbot-pdh-wrap" data-testid={testId}>
      <div className="mbot-pdh">
        <div className="mbot-pdh__identity">
          <span className="mbot-pdh__avatar" aria-hidden="true">{avatar}</span>
          <div className="mbot-pdh__titles">
            <div className="mbot-pdh__name-row">
              <h3 className="mbot-pdh__title">{name}</h3>
              <Badge tone="neutral" size="xs">{accessBadge}</Badge>
              {extraBadges?.map((badge, index) => (
                <Badge key={`${badge.label}-${index}`} tone={EXTRA_TONE_MAP[badge.tone ?? 'neutral']} size="xs">{badge.label}</Badge>
              ))}
            </div>
            {subtitle ? <p className="mbot-pdh__subtitle" title={subtitle}>{subtitle}</p> : null}
          </div>
        </div>
        <ProviderHeaderActions providerName={name} statusBadge={statusBadge} primaryAction={primaryAction} overflowItems={overflowItems} />
      </div>
      {noticeSlot ? <div className="mbot-pdh__notice">{noticeSlot}</div> : null}
    </header>
  );
}
