/**
 * Purpose: Read-only dedicated group directory display and bound project directories (--add-dir) editor for GroupSettingsDrawer.
 * Context: Shows read-only primary group cwd with copy CTA and manages extraDirs via manual input, native Desktop picker, or DirectoryPickerModal.
 * Exports/Usage: Export extractGroupExtraDirs, GroupWorkspaceDirsSectionProps, and GroupWorkspaceDirsSection.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/serverProfilesStore.ts, ../../utils/desktopBridge.ts, ./DirectoryPickerModal.tsx.
 */
import { useEffect, useState } from 'react';
import { Check, Copy, FolderOpen, X } from 'lucide-react';
import { Button, Input, showToast } from '../../components/ui/index.ts';
import { isRemoteServerActive } from '../../store/serverProfilesStore.ts';
import { isTauriDesktopRuntime, pickDirectory } from '../../utils/desktopBridge.ts';
import { DirectoryPickerModal } from './DirectoryPickerModal.tsx';

const MAX_GROUP_EXTRA_DIRS = 16;

export interface GroupWorkspaceDirsSectionProps {
  readonly conversationId?: string;
  readonly cwd: string;
  readonly extraDirs: readonly string[];
  readonly copiedCwd: boolean;
  readonly busy?: boolean;
  readonly busyExtraDirs?: boolean;
  readonly isDesktop?: boolean;
  readonly isRemoteServer?: boolean;
  readonly baseUrl?: string;
  readonly onCopyCwd: () => void;
  readonly onSaveExtraDirs: (nextExtraDirs: string[]) => void;
}

export function extractGroupExtraDirs(meta?: Record<string, unknown>): string[] {
  const raw = meta?.extraDirs;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    dirs.push(trimmed);
    if (dirs.length >= MAX_GROUP_EXTRA_DIRS) break;
  }
  return dirs;
}

export function mergeGroupExtraDir(
  existing: readonly string[],
  candidate: string,
  primaryCwd: string,
): string[] | null {
  const trimmed = candidate.trim();
  const cleanPrimary = primaryCwd.trim();
  if (!trimmed || trimmed === cleanPrimary || existing.length >= MAX_GROUP_EXTRA_DIRS) return null;
  const next: string[] = [];
  const seen = new Set<string>();
  for (const item of existing) {
    const clean = item.trim();
    if (!clean || clean === cleanPrimary || seen.has(clean)) continue;
    seen.add(clean);
    next.push(clean);
  }
  if (seen.has(trimmed) || next.length >= MAX_GROUP_EXTRA_DIRS) return null;
  next.push(trimmed);
  return next;
}

function DedicatedGroupCwdField(props: {
  readonly cwd: string;
  readonly copiedCwd: boolean;
  readonly onCopy: () => void;
}) {
  return (
    <div className="mbot-gs-field">
      <span className="mbot-gs-field-label">群专属目录（主目录）</span>
      <div className="mbot-gs-cwd-row">
        <span
          className="mbot-gs-cwd-path"
          data-testid="group-settings-dedicated-cwd"
          title={props.cwd}
        >
          {props.cwd || '未设置'}
        </span>
        <Button
          variant="secondary"
          size="xs"
          disabled={!props.cwd}
          aria-label="复制群专属目录"
          title={props.copiedCwd ? '已复制' : '复制群专属目录'}
          data-testid="group-settings-copy-cwd"
          onClick={props.onCopy}
        >
          {props.copiedCwd ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{props.copiedCwd ? '已复制' : '复制'}</span>
        </Button>
      </div>
      <p className="mbot-gs-section__hint">存放群记忆、临时文件与附件，不污染项目仓库</p>
    </div>
  );
}

function ExtraDirsList(props: {
  readonly extraDirs: readonly string[];
  readonly busy: boolean;
  readonly onRemove: (dir: string) => void;
}) {
  if (props.extraDirs.length === 0) return null;
  return (
    <div className="mbot-gs-list">
      {props.extraDirs.map((dir) => (
        <div key={dir} className="mbot-gs-extra-dir-row" data-testid="group-settings-extra-dir-row">
          <FolderOpen size={13} aria-hidden="true" />
          <span className="mbot-gs-cwd-path" title={dir}>{dir}</span>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            disabled={props.busy}
            aria-label={`移除关联目录 ${dir}`}
            title={`移除关联目录 ${dir}`}
            onClick={() => props.onRemove(dir)}
          >
            <X size={12} aria-hidden="true" />
          </Button>
        </div>
      ))}
    </div>
  );
}

function ExtraDirsAddBar(props: {
  readonly draft: string;
  readonly busy: boolean;
  readonly atLimit: boolean;
  readonly addDisabled: boolean;
  readonly onDraftChange: (next: string) => void;
  readonly onPick: () => void;
  readonly onAdd: () => void;
}) {
  return (
    <div className="mbot-gs-add-dir-row">
      <Input
        size="sm"
        value={props.draft}
        placeholder="输入关联项目目录路径，如 /path/to/repo"
        data-testid="group-settings-add-dir-input"
        onChange={(e) => props.onDraftChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !props.addDisabled) props.onAdd(); }}
      />
      <Button
        variant="secondary"
        size="sm"
        disabled={props.busy || props.atLimit}
        data-testid="group-settings-pick-extra-dir"
        onClick={props.onPick}
      >
        选择目录
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={props.addDisabled}
        loading={props.busy}
        data-testid="group-settings-add-dir-btn"
        onClick={props.onAdd}
      >
        添加
      </Button>
    </div>
  );
}

function commitPickedExtraDir(
  picked: string | null,
  extraDirs: readonly string[],
  cwd: string,
  onSaveExtraDirs: (nextExtraDirs: string[]) => void,
): void {
  const clean = typeof picked === 'string' ? picked.trim() : '';
  if (!clean) return;
  const merged = mergeGroupExtraDir(extraDirs, clean, cwd);
  if (merged) {
    onSaveExtraDirs(merged);
    return;
  }
  showToast({
    kind: 'info',
    title: '目录未添加',
    detail: '该目录已关联、与群专属目录相同，或已达到 16 个上限。',
  });
}

function ExtraDirsSection(props: {
  readonly extraDirs: readonly string[];
  readonly draft: string;
  readonly busy: boolean;
  readonly addDisabled: boolean;
  readonly onDraftChange: (next: string) => void;
  readonly onPick: () => void;
  readonly onAdd: () => void;
  readonly onRemove: (dir: string) => void;
}) {
  return (
    <div className="mbot-gs-field" data-testid="group-settings-extra-dirs">
      <span className="mbot-gs-field-label">关联项目目录（--add-dir）</span>
      <ExtraDirsList extraDirs={props.extraDirs} busy={props.busy} onRemove={props.onRemove} />
      <ExtraDirsAddBar
        draft={props.draft}
        busy={props.busy}
        atLimit={props.extraDirs.length >= MAX_GROUP_EXTRA_DIRS}
        addDisabled={props.addDisabled}
        onDraftChange={props.onDraftChange}
        onPick={props.onPick}
        onAdd={props.onAdd}
      />
      <p className="mbot-gs-section__hint">
        修改关联项目目录会重置当前群聊活跃会话，并在下次唤醒时通过 --add-dir 挂载全部项目目录。
      </p>
    </div>
  );
}

export function GroupWorkspaceDirsSection(props: GroupWorkspaceDirsSectionProps) {
  const [extraDirDraft, setExtraDirDraft] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => { setExtraDirDraft(''); setPickerOpen(false); }, [props.conversationId]);

  const useNativePicker = (props.isDesktop ?? isTauriDesktopRuntime()) && !(props.isRemoteServer ?? isRemoteServerActive());
  const extraBusy = Boolean(props.busy || props.busyExtraDirs);
  const merged = mergeGroupExtraDir(props.extraDirs, extraDirDraft, props.cwd);

  const handleAdd = (): void => { if (merged) { props.onSaveExtraDirs(merged); setExtraDirDraft(''); } };
  const handlePick = (): void => {
    if (useNativePicker) {
      void pickDirectory().then((picked) => commitPickedExtraDir(picked, props.extraDirs, props.cwd, props.onSaveExtraDirs));
      return;
    }
    setPickerOpen(true);
  };

  return (
    <div className="mbot-gs-dirs-group">
      <DedicatedGroupCwdField cwd={props.cwd} copiedCwd={props.copiedCwd} onCopy={props.onCopyCwd} />
      <ExtraDirsSection
        extraDirs={props.extraDirs}
        draft={extraDirDraft}
        busy={extraBusy}
        addDisabled={extraBusy || merged === null}
        onDraftChange={setExtraDirDraft}
        onPick={handlePick}
        onAdd={handleAdd}
        onRemove={(dir) => props.onSaveExtraDirs(props.extraDirs.filter((item) => item !== dir))}
      />
      <DirectoryPickerModal
        open={pickerOpen}
        title="选择关联项目目录"
        baseUrl={props.baseUrl}
        onClose={() => setPickerOpen(false)}
        onSelect={(picked) => { setPickerOpen(false); commitPickedExtraDir(picked, props.extraDirs, props.cwd, props.onSaveExtraDirs); }}
      />
    </div>
  );
}
