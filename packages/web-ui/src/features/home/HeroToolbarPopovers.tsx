/**
 * Purpose: Escape- and outside-click-safe Hero toolbar popovers (Workspace, PermissionMode).
 * Context: Mounted inside HeroComposer & ComposerBar toolbars; enforces white-space: nowrap and <= 50 lines per function.
 * Exports/Usage: Export WorkspacePopover, PermissionModePopover, ActiveHeroPopover, and useDismissiblePopover.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../model-selector/index.ts, ./homeModel.ts, ./homePopovers.css.
 */
import { useEffect, useState, type RefObject } from 'react';
import { Check, FolderOpen, Globe, ShieldAlert, Terminal, type LucideIcon } from 'lucide-react';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import type { PermissionMode } from '../../types/index.ts';
import { PERMISSION_MODE_META, PermissionModeOptionList, resolvePermissionModeSelection } from '../model-selector/index.ts';
import type { WorkspaceOption } from './homeModel.ts';
import './homePopovers.css';

export type ActiveHeroPopover = 'add' | 'workspace' | 'permission' | null;

export function useDismissiblePopover(
  activePopover: ActiveHeroPopover,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  useEffect(() => {
    if (!activePopover) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [activePopover, containerRef, onClose]);
}

function WorkspaceOptionItem({
  opt,
  isCurrent,
  onSelect,
}: {
  opt: WorkspaceOption;
  isCurrent: boolean;
  onSelect: (cwd: string) => void;
}) {
  return (
    <button
      type="button"
      className={isCurrent ? 'mbot-hero-cwd-option mbot-hero-cwd-option--active' : 'mbot-hero-cwd-option'}
      onClick={() => onSelect(opt.cwd)}
    >
      <FolderOpen size={14} className="mbot-hero-cwd-option__icon" aria-hidden="true" />
      <span className="mbot-hero-cwd-option__body">
        <span className="mbot-hero-cwd-option__name">{opt.basename}</span>
        <span className="mbot-hero-cwd-option__path">{opt.cwd}</span>
      </span>
      {isCurrent ? <Check size={14} className="mbot-hero-cwd-option__check" /> : null}
    </button>
  );
}

export function WorkspacePopover({
  options,
  activeCwd,
  placement = 'top-left',
  onSelectCwd,
}: {
  options: readonly WorkspaceOption[];
  activeCwd: string;
  placement?: 'top-left' | 'bottom-right';
  onSelectCwd: (cwd: string) => void;
}) {
  const [customPath, setCustomPath] = useState('');
  const applyCustom = () => {
    const trimmed = customPath.trim();
    if (!trimmed) return;
    onSelectCwd(trimmed);
    setCustomPath('');
  };
  const popoverClass = placement === 'bottom-right'
    ? 'mbot-hero-popover mbot-hero-popover--wide mbot-hero-popover--bottom-right'
    : 'mbot-hero-popover mbot-hero-popover--wide';

  return (
    <div className={popoverClass} role="dialog" aria-label="切换工作目录">
      <div className="mbot-hero-popover__head">
        <span className="mbot-hero-popover__title">📁 工作目录</span>
        <Badge tone="neutral" size="xs" mono>{options.length} 个候选</Badge>
      </div>
      <div className="mbot-hero-popover__list">
        {options.map((opt) => (
          <WorkspaceOptionItem key={opt.cwd} opt={opt} isCurrent={opt.cwd === activeCwd} onSelect={onSelectCwd} />
        ))}
      </div>
      <div className="mbot-hero-popover__custom">
        <Input
          size="sm"
          value={customPath}
          placeholder="输入自定义本地工作目录路径…"
          aria-label="自定义工作目录路径"
          onChange={(e) => setCustomPath(e.target.value)}
          onKeyDown={(e) => (e.key === 'Enter' ? (e.preventDefault(), applyCustom()) : undefined)}
        />
        <Button variant="secondary" size="sm" disabled={!customPath.trim()} onClick={applyCustom}>应用</Button>
      </div>
    </div>
  );
}

const FULL_ACCESS_ITEMS: ReadonlyArray<{ icon: LucideIcon; title: string; description: string }> = [
  { icon: FolderOpen, title: '工作区外文件访问与编辑', description: '常规操作直接允许，并支持读取或修改工作区外文件。' },
  { icon: Terminal, title: '终端与联网命令执行', description: '无需逐次审批即可运行本地脚本、构建命令与联网工具。' },
  { icon: Globe, title: '自主外部资源调用', description: '允许代理自主拉取外部依赖与网络请求。' },
];

function FullAccessConfirmView({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="mbot-hero-popover mbot-hero-popover--wide" role="dialog" aria-label="确认开启完全访问模式">
      <div className="mbot-hero-popover__head">
        <span className="mbot-hero-popover__title mbot-perm-confirm__title">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>确认开启完全访问</span>
        </span>
      </div>
      <div className="mbot-perm-confirm__list">
        {FULL_ACCESS_ITEMS.map(({ icon: Icon, title, description }) => (
          <div key={title} className="mbot-perm-confirm__item">
            <Icon size={15} className="mbot-perm-confirm__icon" aria-hidden="true" />
            <div className="mbot-perm-confirm__text">
              <div className="mbot-perm-confirm__item-title">{title}</div>
              <div className="mbot-perm-confirm__item-desc">{description}</div>
            </div>
          </div>
        ))}
      </div>
      <p className="mbot-perm-confirm__note">内置极高风险破坏性操作仍受安全边界约束，建议仅在受信任代码库或沙箱中启用。</p>
      <div className="mbot-perm-confirm__actions">
        <Button variant="ghost" size="sm" onClick={onCancel}>取消</Button>
        <Button variant="cta" size="sm" onClick={onConfirm}>确认开启完全访问</Button>
      </div>
    </div>
  );
}

export function PermissionModePopover({
  value,
  onSelect,
}: {
  value: PermissionMode;
  onSelect: (mode: PermissionMode) => void;
}) {
  const [confirmingBypass, setConfirmingBypass] = useState(false);

  if (confirmingBypass) {
    return (
      <FullAccessConfirmView
        onCancel={() => setConfirmingBypass(false)}
        onConfirm={() => { setConfirmingBypass(false); onSelect('bypass'); }}
      />
    );
  }

  return (
    <div className="mbot-hero-popover mbot-hero-popover--wide" role="dialog" aria-label="会话工具权限档位">
      <div className="mbot-hero-popover__head">
        <span className="mbot-hero-popover__title">🛡️ 会话权限策略</span>
        <Badge tone={value === 'bypass' ? 'warn' : 'neutral'} size="xs">{PERMISSION_MODE_META[value].short}</Badge>
      </div>
      <div className="mbot-hero-popover__list">
        <PermissionModeOptionList
          value={value}
          ariaLabel="会话工具权限档位"
          onSelectMode={(mode) => {
            const res = resolvePermissionModeSelection(value, mode);
            if (res.needsFullAccessConfirm) setConfirmingBypass(true);
            else if (res.appliedMode) onSelect(res.appliedMode);
          }}
        />
      </div>
    </div>
  );
}
