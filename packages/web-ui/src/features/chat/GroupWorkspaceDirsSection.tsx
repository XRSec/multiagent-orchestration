/**
 * Purpose: Bound project directories (--add-dir) editor for GroupSettingsDrawer.
 * Context: Manages extraDirs via manual input, native Desktop picker, or DirectoryPickerModal while hiding internal group workspace paths.
 * Exports/Usage: Export extractGroupExtraDirs, mergeGroupExtraDir, GroupWorkspaceDirsSectionProps, and GroupWorkspaceDirsSection.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/serverProfilesStore.ts, ../../utils/desktopBridge.ts, ./DirectoryPickerModal.tsx.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen, X } from 'lucide-react';
import { Button, Input, showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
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

function ExtraDirsList(props: {
  readonly extraDirs: readonly string[];
  readonly busy: boolean;
  readonly onRemove: (dir: string) => void;
}) {
  const { t } = useTranslation('chat');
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
            aria-label={t('groupSettings.extraDirRemoveAria', { dir })}
            title={t('groupSettings.extraDirRemoveAria', { dir })}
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
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-gs-add-dir-row">
      <Input
        size="sm"
        value={props.draft}
        placeholder={t('groupSettings.extraDirPlaceholder')}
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
        {t('groupSettings.pickDirBtn')}
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={props.addDisabled}
        loading={props.busy}
        data-testid="group-settings-add-dir-btn"
        onClick={props.onAdd}
      >
        {t('groupSettings.addDirBtn')}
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
    title: i18n.t('chat:groupSettings.extraDirNotAddedTitle'),
    detail: i18n.t('chat:groupSettings.extraDirNotAddedDetail'),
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
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-gs-field" data-testid="group-settings-extra-dirs">
      <span className="mbot-gs-field-label">{t('groupSettings.extraDirsLabel')}</span>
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
        {t('groupSettings.extraDirsHint')}
      </p>
    </div>
  );
}

export function GroupWorkspaceDirsSection(props: GroupWorkspaceDirsSectionProps) {
  const { t } = useTranslation('chat');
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
        title={t('groupSettings.extraDirModalTitle')}
        baseUrl={props.baseUrl}
        onClose={() => setPickerOpen(false)}
        onSelect={(picked) => { setPickerOpen(false); commitPickedExtraDir(picked, props.extraDirs, props.cwd, props.onSaveExtraDirs); }}
      />
    </div>
  );
}
