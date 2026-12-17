/**
 * Purpose: Floating view-options popover menu with secondary submenus for sidebar grouping, sorting, filtering, display, and projects.
 * Context: Mounted on the right side of the sidebar section header in ProjectGroupSection.tsx (switches: 显示 AI 对话, 显示自动化任务).
 * Exports/Usage: Export SidebarViewOptionsMenu and SidebarViewOptionsMenuProps.
 * Prerequisites: React 19, react-dom, lucide-react, ./sidebarViewOptions.ts, ./sidebarViewOptions.css.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import {
  SIDEBAR_DISPLAY_ITEMS,
  SIDEBAR_FILTER_OPTIONS,
  SIDEBAR_GROUP_OPTIONS,
  SIDEBAR_ORIGIN_OPTIONS,
  SIDEBAR_SORT_OPTIONS,
  SIDEBAR_TITLE_OPTIONS,
  focusOnlySidebarProject,
  hasActiveSidebarFilters,
  resetSidebarViewOptions,
  showAllSidebarProjects,
  toggleHiddenProjectKey,
  updateSidebarViewOptions,
  type DiscoveredSidebarProject,
  type SidebarDisplayOptions,
  type SidebarViewOptions,
} from './sidebarViewOptions.ts';
import './sidebarViewOptions.css';

export interface SidebarViewOptionsMenuProps {
  options: SidebarViewOptions;
  discoveredProjects: readonly DiscoveredSidebarProject[];
}

type SubmenuKey = 'groupBy' | 'sortBy' | 'filterStatus' | 'originFilter' | 'titleDisplay' | 'display' | 'projects';

interface FloatingPos {
  top: number;
  left: number;
}

function findOptionLabel<T extends string>(items: readonly { value: T; label: string }[], value: T): string {
  return items.find((item) => item.value === value)?.label ?? value;
}

function clampPopoverPos(rect: DOMRect): FloatingPos {
  const width = 220;
  const estHeight = 340;
  const maxLeft = Math.max(8, window.innerWidth - width - 8);
  const maxTop = Math.max(8, window.innerHeight - estHeight - 8);
  return {
    top: Math.min(maxTop, Math.max(8, rect.bottom + 4)),
    left: Math.min(maxLeft, Math.max(8, rect.left)),
  };
}

function computeSubmenuPos(rowEl: HTMLElement | null, popoverEl: HTMLElement | null): FloatingPos {
  const rowRect = rowEl?.getBoundingClientRect();
  const popRect = popoverEl?.getBoundingClientRect();
  if (!rowRect || !popRect) return { top: 48, left: 240 };
  const subWidth = 220;
  const openRight = popRect.right + subWidth + 10 <= window.innerWidth;
  const left = openRight ? popRect.right + 4 : Math.max(8, popRect.left - subWidth - 4);
  const top = Math.min(Math.max(8, window.innerHeight - 260), Math.max(8, rowRect.top - 4));
  return { top, left };
}

function SubmenuTriggerRow(props: {
  label: string;
  valueText: string;
  active: boolean;
  onActivate: (el: HTMLElement) => void;
  onToggleClick: (el: HTMLElement) => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={props.active}
      className={`mbot-view-opts-row${props.active ? ' mbot-view-opts-row--active' : ''}`}
      onMouseEnter={(e) => props.onActivate(e.currentTarget)}
      onClick={(e) => props.onToggleClick(e.currentTarget)}
    >
      <span className="mbot-view-opts-row__label">{props.label}</span>
      <span className="mbot-view-opts-row__value">
        <span>{props.valueText}</span>
        <ChevronRight size={12} aria-hidden="true" />
      </span>
    </button>
  );
}

function RadioSubmenuPanel<T extends string>(props: {
  items: readonly { value: T; label: string }[];
  selectedValue: T;
  onSelect: (value: T) => void;
}) {
  return (
    <>
      {props.items.map((item) => {
        const checked = item.value === props.selectedValue;
        return (
          <button
            key={item.value}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            className="mbot-view-opts-item"
            onClick={() => props.onSelect(item.value)}
          >
            <span className="mbot-view-opts-item__check" aria-hidden="true">
              {checked ? <Check size={13} /> : null}
            </span>
            <span className="mbot-view-opts-item__text">{item.label}</span>
          </button>
        );
      })}
    </>
  );
}

function DisplaySubmenuPanel({ display }: { display: SidebarDisplayOptions }) {
  return (
    <>
      {SIDEBAR_DISPLAY_ITEMS.map((item) => {
        const checked = display[item.key];
        return (
          <button
            key={item.key}
            type="button"
            role="menuitemcheckbox"
            aria-checked={checked}
            className="mbot-view-opts-item"
            onClick={() => updateSidebarViewOptions({ display: { [item.key]: !checked } })}
          >
            <span className="mbot-view-opts-item__check" aria-hidden="true">
              {checked ? <Check size={13} /> : null}
            </span>
            <span className="mbot-view-opts-item__text">{item.label}</span>
          </button>
        );
      })}
    </>
  );
}

function ProjectSubmenuRow(props: {
  proj: DiscoveredSidebarProject;
  visible: boolean;
  allKeys: readonly string[];
}) {
  const { t } = useTranslation('sidebar');
  const { proj, visible, allKeys } = props;
  return (
    <div className="mbot-view-opts-project-row">
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={visible}
        className="mbot-view-opts-item"
        title={proj.cwd || proj.projectLabel}
        onClick={() => toggleHiddenProjectKey(proj.projectKey)}
      >
        <span className="mbot-view-opts-item__check" aria-hidden="true">
          {visible ? <Check size={13} /> : null}
        </span>
        <span className="mbot-view-opts-item__text">{proj.projectLabel}</span>
        <span className="mbot-view-opts-item__count">{proj.count}</span>
      </button>
      <button
        type="button"
        className="mbot-view-opts-only-btn"
        onClick={() => focusOnlySidebarProject(proj.projectKey, allKeys)}
      >
        {t('viewOptionsMenu.onlyThisProject')}
      </button>
    </div>
  );
}

function ProjectsSubmenuPanel(props: {
  projects: readonly DiscoveredSidebarProject[];
  hiddenKeys: readonly string[];
}) {
  const { t } = useTranslation('sidebar');
  const hiddenSet = new Set(props.hiddenKeys);
  const allKeys = props.projects.map((p) => p.projectKey);
  if (props.projects.length === 0) {
    return <p className="mbot-view-opts-empty">{t('viewOptionsMenu.noProjects')}</p>;
  }
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className="mbot-view-opts-item"
        disabled={props.hiddenKeys.length === 0}
        onClick={() => showAllSidebarProjects()}
      >
        <span className="mbot-view-opts-item__check" aria-hidden="true" />
        <span className="mbot-view-opts-item__text">{t('viewOptionsMenu.showAllProjects')}</span>
      </button>
      <div className="mbot-view-opts-divider" role="separator" />
      {props.projects.map((proj) => (
        <ProjectSubmenuRow
          key={proj.projectKey}
          proj={proj}
          visible={!hiddenSet.has(proj.projectKey)}
          allKeys={allKeys}
        />
      ))}
    </>
  );
}

function renderSubmenuBody(
  activeSubmenu: SubmenuKey,
  options: SidebarViewOptions,
  discoveredProjects: readonly DiscoveredSidebarProject[],
) {
  switch (activeSubmenu) {
    case 'groupBy':
      return <RadioSubmenuPanel items={SIDEBAR_GROUP_OPTIONS} selectedValue={options.groupBy} onSelect={(groupBy) => updateSidebarViewOptions({ groupBy })} />;
    case 'sortBy':
      return <RadioSubmenuPanel items={SIDEBAR_SORT_OPTIONS} selectedValue={options.sortBy} onSelect={(sortBy) => updateSidebarViewOptions({ sortBy })} />;
    case 'filterStatus':
      return <RadioSubmenuPanel items={SIDEBAR_FILTER_OPTIONS} selectedValue={options.filterStatus} onSelect={(filterStatus) => updateSidebarViewOptions({ filterStatus })} />;
    case 'originFilter':
      return <RadioSubmenuPanel items={SIDEBAR_ORIGIN_OPTIONS} selectedValue={options.originFilter} onSelect={(originFilter) => updateSidebarViewOptions({ originFilter })} />;
    case 'titleDisplay':
      return <RadioSubmenuPanel items={SIDEBAR_TITLE_OPTIONS} selectedValue={options.titleDisplay} onSelect={(titleDisplay) => updateSidebarViewOptions({ titleDisplay })} />;
    case 'display':
      return <DisplaySubmenuPanel display={options.display} />;
    case 'projects':
      return <ProjectsSubmenuPanel projects={discoveredProjects} hiddenKeys={options.hiddenProjectKeys} />;
  }
}

function ActiveSubmenuPortal(props: {
  activeSubmenu: SubmenuKey | null;
  pos: FloatingPos;
  submenuRef: RefObject<HTMLDivElement | null>;
  options: SidebarViewOptions;
  discoveredProjects: readonly DiscoveredSidebarProject[];
}) {
  if (!props.activeSubmenu) return null;
  return (
    <div
      ref={props.submenuRef}
      role="menu"
      className="mbot-view-opts-submenu"
      style={{ top: `${props.pos.top}px`, left: `${props.pos.left}px` }}
    >
      {renderSubmenuBody(props.activeSubmenu, props.options, props.discoveredProjects)}
    </div>
  );
}

function buildPopoverRows(
  options: SidebarViewOptions,
  discoveredProjects: readonly DiscoveredSidebarProject[],
): readonly { key: SubmenuKey; label: string; valueText: string }[] {
  const displayChecked = SIDEBAR_DISPLAY_ITEMS.filter((i) => options.display[i.key]).length;
  const visibleProj = discoveredProjects.filter((p) => !options.hiddenProjectKeys.includes(p.projectKey)).length;
  return [
    { key: 'groupBy', label: i18n.t('sidebar:viewOptionsMenu.rowGroupBy'), valueText: findOptionLabel(SIDEBAR_GROUP_OPTIONS, options.groupBy) },
    { key: 'sortBy', label: i18n.t('sidebar:viewOptionsMenu.rowSortBy'), valueText: findOptionLabel(SIDEBAR_SORT_OPTIONS, options.sortBy) },
    { key: 'filterStatus', label: i18n.t('sidebar:viewOptionsMenu.rowFilterStatus'), valueText: findOptionLabel(SIDEBAR_FILTER_OPTIONS, options.filterStatus) },
    { key: 'originFilter', label: i18n.t('sidebar:viewOptionsMenu.rowOriginFilter'), valueText: findOptionLabel(SIDEBAR_ORIGIN_OPTIONS, options.originFilter) },
    { key: 'titleDisplay', label: i18n.t('sidebar:viewOptionsMenu.rowTitleDisplay'), valueText: findOptionLabel(SIDEBAR_TITLE_OPTIONS, options.titleDisplay) },
    { key: 'display', label: i18n.t('sidebar:viewOptionsMenu.rowDisplay'), valueText: `${displayChecked}/${SIDEBAR_DISPLAY_ITEMS.length}` },
    { key: 'projects', label: i18n.t('sidebar:viewOptionsMenu.rowProjects'), valueText: options.hiddenProjectKeys.length === 0 ? i18n.t('sidebar:viewOptionsMenu.projectsAll') : `${visibleProj}/${discoveredProjects.length}` },
  ];
}

function ViewOptionsSwitchRow(props: {
  label: string;
  checked: boolean;
  testId?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={props.checked}
      className="mbot-view-opts-item"
      data-testid={props.testId}
      onClick={props.onToggle}
    >
      <span className="mbot-view-opts-item__text">{props.label}</span>
      <span className={`mbot-view-opts-switch${props.checked ? ' mbot-view-opts-switch--on' : ''}`} aria-hidden="true">
        <span className="mbot-view-opts-switch__thumb" />
      </span>
    </button>
  );
}

function ViewOptionsPopoverContent(props: {
  options: SidebarViewOptions;
  discoveredProjects: readonly DiscoveredSidebarProject[];
  activeSubmenu: SubmenuKey | null;
  isFiltered: boolean;
  onActivateSubmenu: (key: SubmenuKey, el: HTMLElement) => void;
  onToggleSubmenu: (key: SubmenuKey, el: HTMLElement) => void;
}) {
  const { t } = useTranslation('sidebar');
  const rows = buildPopoverRows(props.options, props.discoveredProjects);
  return (
    <>
      {rows.map((row) => (
        <SubmenuTriggerRow
          key={row.key}
          label={row.label}
          valueText={row.valueText}
          active={props.activeSubmenu === row.key}
          onActivate={(el) => props.onActivateSubmenu(row.key, el)}
          onToggleClick={(el) => props.onToggleSubmenu(row.key, el)}
        />
      ))}
      <div className="mbot-view-opts-divider" role="separator" />
      <ViewOptionsSwitchRow
        label={t('viewOptionsMenu.showAiChats')}
        checked={props.options.showBackgroundWorkspaces}
        testId="view-opts-toggle-ai"
        onToggle={() => updateSidebarViewOptions({ showBackgroundWorkspaces: !props.options.showBackgroundWorkspaces })}
      />
      <ViewOptionsSwitchRow
        label={t('viewOptionsMenu.showAutomationTasks')}
        checked={props.options.showAutomationTasks}
        testId="view-opts-toggle-automation"
        onToggle={() => updateSidebarViewOptions({ showAutomationTasks: !props.options.showAutomationTasks })}
      />
      {props.isFiltered ? (
        <>
          <div className="mbot-view-opts-divider" role="separator" />
          <button type="button" role="menuitem" className="mbot-view-opts-item mbot-view-opts-reset-btn" onClick={() => resetSidebarViewOptions()}>
            <RotateCcw size={12} aria-hidden="true" />
            <span>{t('viewOptionsMenu.resetDefaults')}</span>
          </button>
        </>
      ) : null}
    </>
  );
}

function usePopoverDismiss(
  open: boolean,
  setOpen: (v: boolean) => void,
  setActiveSubmenu: (k: SubmenuKey | null) => void,
  refs: readonly RefObject<HTMLElement | null>[],
): void {
  useEffect(() => {
    if (!open) {
      setActiveSubmenu(null);
      return;
    }
    const onDown = (ev: MouseEvent): void => {
      const target = ev.target as Node;
      if (refs.every((r) => !r.current?.contains(target))) setOpen(false);
    };
    const onEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [open, setOpen, setActiveSubmenu, refs]);
}

function ViewOptionsFloatingPortal(props: {
  open: boolean;
  popoverRef: RefObject<HTMLDivElement | null>;
  submenuRef: RefObject<HTMLDivElement | null>;
  popoverPos: FloatingPos;
  submenuPos: FloatingPos;
  activeSubmenu: SubmenuKey | null;
  options: SidebarViewOptions;
  discoveredProjects: readonly DiscoveredSidebarProject[];
  isFiltered: boolean;
  onActivateSubmenu: (key: SubmenuKey, el: HTMLElement) => void;
  onToggleSubmenu: (key: SubmenuKey, el: HTMLElement) => void;
}) {
  const { t } = useTranslation('sidebar');
  if (!props.open || typeof document === 'undefined') return null;
  return createPortal(
    <>
      <div
        ref={props.popoverRef}
        role="menu"
        aria-label={t('viewOptionsMenu.menuAria')}
        className="mbot-view-opts-popover"
        style={{ top: `${props.popoverPos.top}px`, left: `${props.popoverPos.left}px` }}
      >
        <ViewOptionsPopoverContent
          options={props.options}
          discoveredProjects={props.discoveredProjects}
          activeSubmenu={props.activeSubmenu}
          isFiltered={props.isFiltered}
          onActivateSubmenu={props.onActivateSubmenu}
          onToggleSubmenu={props.onToggleSubmenu}
        />
      </div>
      <ActiveSubmenuPortal
        activeSubmenu={props.activeSubmenu}
        pos={props.submenuPos}
        submenuRef={props.submenuRef}
        options={props.options}
        discoveredProjects={props.discoveredProjects}
      />
    </>,
    document.body,
  );
}

export function SidebarViewOptionsMenu({ options, discoveredProjects }: SidebarViewOptionsMenuProps) {
  const { t } = useTranslation('sidebar');
  const [open, setOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState<SubmenuKey | null>(null);
  const [popoverPos, setPopoverPos] = useState<FloatingPos>({ top: 48, left: 12 });
  const [submenuPos, setSubmenuPos] = useState<FloatingPos>({ top: 48, left: 236 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const isFiltered = hasActiveSidebarFilters(options);

  usePopoverDismiss(open, setOpen, setActiveSubmenu, [btnRef, popoverRef, submenuRef]);

  const toggleMenu = (): void => {
    if (!open && btnRef.current) setPopoverPos(clampPopoverPos(btnRef.current.getBoundingClientRect()));
    setOpen((v) => !v);
  };
  const openSubmenu = (key: SubmenuKey, rowEl: HTMLElement): void => {
    setActiveSubmenu(key);
    setSubmenuPos(computeSubmenuPos(rowEl, popoverRef.current));
  };
  const toggleSubmenu = (key: SubmenuKey, rowEl: HTMLElement): void => {
    if (activeSubmenu === key) setActiveSubmenu(null);
    else openSubmenu(key, rowEl);
  };

  return (
    <>
      <button
        ref={btnRef} type="button" data-testid="sidebar-view-options-btn" onClick={toggleMenu}
        className={`mbot-view-opts-btn${open ? ' mbot-view-opts-btn--open' : ''}`}
        aria-label={t('viewOptionsMenu.menuAria')} aria-haspopup="menu" aria-expanded={open} title={t('viewOptionsMenu.btnTitle')}
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
        {isFiltered ? <span className="mbot-view-opts-btn__dot" aria-hidden="true" /> : null}
      </button>
      <ViewOptionsFloatingPortal
        open={open} popoverRef={popoverRef} submenuRef={submenuRef}
        popoverPos={popoverPos} submenuPos={submenuPos} activeSubmenu={activeSubmenu}
        options={options} discoveredProjects={discoveredProjects} isFiltered={isFiltered}
        onActivateSubmenu={openSubmenu} onToggleSubmenu={toggleSubmenu}
      />
    </>
  );
}
