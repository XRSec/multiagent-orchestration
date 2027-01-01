/**
 * Purpose: Unified MBot + custom partner state & action controller hook for NewCollaborationHome and HeroComposer.
 * Context: Defaults to MBot (@default), supports 1-DM / N-Group collaboration, synced model->harness selection, and settings permission inheritance.
 * Exports/Usage: Export useHeroComposerState for HeroComposer.tsx and NewCollaborationHome.tsx.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../composer/*, ../model-selector/*, ./homeModel.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  ConversationRecord,
  EffortLevel,
  GroupReplyMode,
  HarnessId,
  ImageAttachment,
  ImportScanResult,
  PermissionMode,
  RegisteredPartnerRecord,
} from '../../types/index.ts';
import {
  extractMentionsFromText,
  extractRequestedSkillsFromText,
  useImageAttachments,
  type ComposerEditorElement,
  type ComposerEditorHandle,
  type MentionCandidate,
} from '../composer/index.ts';
import {
  useAutoResizeTextarea,
  useImeComposition,
  useImeEnterKeyDown,
  useMentionPicker,
  useTriggerInserter,
} from '../composer/useComposerState.ts';
import { useInlineSkillPalette, useSyncedDiscoveredSkills } from '../composer/useSlashCommandController.ts';
import type { PartnerPickerMode, UnifiedModelSelectionPatch } from '../model-selector/index.ts';
import { composerDraftPersistence, HOME_DRAFT_SCOPE } from '../../utils/composerDraftPersistence.ts';
import { useHeroWorktreeController, type HeroWorktreeController } from './HeroBranchWorktreeCapsule.tsx';
import type { ActiveHeroPopover } from './HeroToolbarPopovers.tsx';
import { resolveHeroWorktreeLaunchTarget } from './heroWorktreeModel.ts';
import { useProjectStore } from '../projects/index.ts';
import {
  addHomeWorkspaceFolder,
  buildSelectableHeroPartners,
  extractFolderBasename,
  harvestWorkspaceOptions,
  isPrivateMbotInternalPath,
  loadHomeWorkspaceFolderPrefs,
  normalizePartnerId,
  reconcileSelectedPartnerIds,
  removeHomeWorkspaceFolder,
  resolveFallbackWorkspaceCwd,
  resolveHeroLaunchSummary,
  resolveHeroSubmissionSpec,
  resolveInitialWorkspaceCwd,
  restoreHiddenWorkspaceFolders,
  saveHomeWorkspaceFolderPrefs,
  type HomeWorkspaceFolderPrefs,
  type StarterSuggestion,
  type WorkspaceProjectRef,
} from './homeModel.ts';

function useWorkspaceFolderActions(params: {
  folderPrefs: HomeWorkspaceFolderPrefs;
  setFolderPrefs: Dispatch<SetStateAction<HomeWorkspaceFolderPrefs>>;
  cwd: string;
  setCwd: Dispatch<SetStateAction<string>>;
  setCustomized: Dispatch<SetStateAction<boolean>>;
  conversations: ReturnType<typeof useDaemonStore<ConversationRecord[]>>;
  importScan: ReturnType<typeof useDaemonStore<ImportScanResult | null>>;
  defaultCwd: string;
  stateDir: string | undefined;
  projects: readonly WorkspaceProjectRef[];
}) {
  const { folderPrefs, setFolderPrefs, cwd, setCwd, setCustomized, conversations, importScan, defaultCwd, stateDir, projects } = params;
  const selectCwd = useCallback((nextCwd: string) => {
    const clean = nextCwd.trim();
    if (clean && isPrivateMbotInternalPath(clean, stateDir)) return;
    setCwd(clean || '.');
    setCustomized(true);
  }, [setCwd, setCustomized, stateDir]);

  const addCustomCwd = useCallback((nextCwd: string) => {
    const clean = nextCwd.trim();
    if (!clean || isPrivateMbotInternalPath(clean, stateDir)) return;
    setFolderPrefs((prev) => { const next = addHomeWorkspaceFolder(prev, clean, stateDir); saveHomeWorkspaceFolderPrefs(next); return next; });
    setCwd(clean);
    setCustomized(true);
  }, [setFolderPrefs, setCwd, setCustomized, stateDir]);

  const removeCwd = useCallback((targetCwd: string) => {
    const cleanTarget = targetCwd.trim();
    if (!cleanTarget || cleanTarget === '.') return;
    const nextPrefs = removeHomeWorkspaceFolder(folderPrefs, cleanTarget);
    saveHomeWorkspaceFolderPrefs(nextPrefs);
    setFolderPrefs(nextPrefs);
    if (cleanTarget !== cwd.trim()) return;
    const remaining = harvestWorkspaceOptions(conversations, importScan, '', defaultCwd, nextPrefs, stateDir, projects);
    setCwd(resolveFallbackWorkspaceCwd(remaining));
    setCustomized(true);
  }, [folderPrefs, setFolderPrefs, cwd, setCwd, setCustomized, conversations, importScan, defaultCwd, stateDir, projects]);

  const restoreHiddenCwds = useCallback(() => {
    setFolderPrefs((prev) => { const next = restoreHiddenWorkspaceFolders(prev); saveHomeWorkspaceFolderPrefs(next); return next; });
  }, [setFolderPrefs]);

  return { selectCwd, addCustomCwd, removeCwd, restoreHiddenCwds };
}

function useHeroWorkspaceState() {
  const { t } = useTranslation('home');
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const conversations = useDaemonStore((s) => s.conversations);
  const importScan = useDaemonStore((s) => s.importScan);
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const stateDir = useDaemonStore((s) => s.health?.stateDir);
  const projects = useProjectStore((s) => s.projects);
  const [folderPrefs, setFolderPrefs] = useState<HomeWorkspaceFolderPrefs>(() => loadHomeWorkspaceFolderPrefs());
  const [cwd, setCwd] = useState(() =>
    resolveInitialWorkspaceCwd(conversations, importScan, defaultCwd, folderPrefs, stateDir, projects),
  );
  const [customized, setCustomized] = useState(false);

  useEffect(() => { setCustomized(false); }, [daemonBaseUrl]);
  useEffect(() => {
    const cwdIsPrivate = isPrivateMbotInternalPath(cwd, stateDir);
    if (customized && !cwdIsPrivate) return;
    const next = resolveInitialWorkspaceCwd(conversations, importScan, defaultCwd, folderPrefs, stateDir, projects);
    if (next !== cwd) setCwd(next);
    if (cwdIsPrivate) setCustomized(false);
  }, [conversations, importScan, defaultCwd, folderPrefs, customized, stateDir, projects, cwd]);

  const actions = useWorkspaceFolderActions({
    folderPrefs, setFolderPrefs, cwd, setCwd, setCustomized, conversations, importScan, defaultCwd, stateDir, projects,
  });
  const options = useMemo(
    () => harvestWorkspaceOptions(conversations, importScan, cwd, defaultCwd, folderPrefs, stateDir, projects),
    [conversations, importScan, cwd, defaultCwd, folderPrefs, stateDir, projects, t],
  );
  return {
    daemonBaseUrl,
    cwd,
    cwdBasename: extractFolderBasename(cwd),
    options,
    hiddenCount: folderPrefs.hiddenCwds.length,
    ...actions,
  };
}

function useHeroModelOverrides(defaultTaskPermissionMode: PermissionMode) {
  const [modelOverride, setModelOverride] = useState<string | null>(null);
  const [engineOverride, setEngineOverride] = useState<HarnessId | null>(null);
  const [effortLevel, setEffortLevel] = useState<EffortLevel>('high');
  const [ultracode, setUltracode] = useState(false);
  const [fastMode, setFastMode] = useState(false);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(defaultTaskPermissionMode);
  const [permissionCustomized, setPermissionCustomized] = useState(false);

  useEffect(() => {
    if (!permissionCustomized) setPermissionMode(defaultTaskPermissionMode);
  }, [defaultTaskPermissionMode, permissionCustomized]);

  const selectPermissionMode = useCallback((next: PermissionMode) => {
    setPermissionMode(next);
    setPermissionCustomized(true);
  }, []);

  const resetPermissionMode = useCallback(() => {
    setPermissionMode(defaultTaskPermissionMode);
    setPermissionCustomized(false);
  }, [defaultTaskPermissionMode]);

  const applyPartnerDefaults = useCallback((p: RegisteredPartnerRecord | undefined) => {
    setEngineOverride(null);
    if (!p) { setModelOverride(null); setFastMode(false); resetPermissionMode(); return; }
    setModelOverride(p.defaultModel?.trim() || p.model?.trim() || null);
    if (p.defaultEffort) setEffortLevel(p.defaultEffort);
    setUltracode(Boolean(p.ultracode));
    setFastMode(Boolean(p.fastMode));
    if (p.defaultPermissionMode) { setPermissionMode(p.defaultPermissionMode); setPermissionCustomized(true); }
    else resetPermissionMode();
  }, [resetPermissionMode]);

  return {
    modelOverride, setModelOverride, engineOverride, setEngineOverride,
    effortLevel, setEffortLevel, ultracode, setUltracode, fastMode, setFastMode,
    permissionMode, selectPermissionMode, resetPermissionMode, applyPartnerDefaults,
  };
}

function useHeroPartnerActions(
  selectablePartners: readonly RegisteredPartnerRecord[],
  setRawSelectedIds: Dispatch<SetStateAction<string[]>>,
  setModeState: Dispatch<SetStateAction<PartnerPickerMode>>,
  ov: ReturnType<typeof useHeroModelOverrides>,
) {
  const toggleGroupMember = useCallback((rawId: string) => {
    const partnerId = normalizePartnerId(rawId);
    ov.setEngineOverride(null);
    setRawSelectedIds((prev) => {
      const base = reconcileSelectedPartnerIds(prev, selectablePartners);
      return base.includes(partnerId) ? (base.length > 1 ? base.filter((id) => id !== partnerId) : base) : [...base, partnerId];
    });
  }, [selectablePartners, ov, setRawSelectedIds]);

  const selectSolo = useCallback((rawId: string) => {
    const id = normalizePartnerId(rawId);
    setModeState('solo');
    setRawSelectedIds([id]);
    ov.applyPartnerDefaults(selectablePartners.find((p) => p.partnerId === id));
  }, [selectablePartners, ov, setRawSelectedIds, setModeState]);

  const setMode = useCallback((nextMode: PartnerPickerMode) => {
    setModeState(nextMode);
    if (nextMode === 'solo') {
      ov.setEngineOverride(null);
      setRawSelectedIds((prev) => {
        const reconciled = reconcileSelectedPartnerIds(prev, selectablePartners);
        return reconciled.slice(0, 1);
      });
    }
  }, [selectablePartners, ov, setRawSelectedIds, setModeState]);

  const ensureIncluded = useCallback((rawId: string) => {
    if (rawId === 'all') return;
    const id = normalizePartnerId(rawId);
    setRawSelectedIds((prev) => {
      const next = prev.includes(id) ? prev : [...prev, id];
      if (next.length >= 2) setModeState('group');
      return next;
    });
  }, [setRawSelectedIds, setModeState]);

  return { toggleGroupMember, togglePartner: toggleGroupMember, selectSolo, setMode, ensureIncluded };
}

function useHeroRuntimeAndModeState() {
  const partners = useDaemonStore((s) => s.partners);
  const defaultHarness = useDaemonStore((s) => s.settings.defaultHarness);
  const defaultTaskPermissionMode = useDaemonStore((s) => s.settings.defaultTaskPermissionMode);
  const selectablePartners = useMemo(() => buildSelectableHeroPartners(partners, defaultHarness), [partners, defaultHarness]);
  const [rawSelectedIds, setRawSelectedIds] = useState<string[]>([]);
  const [mode, setModeState] = useState<PartnerPickerMode>('solo');
  const [replyMode, setReplyMode] = useState<GroupReplyMode>('lead');
  const ov = useHeroModelOverrides(defaultTaskPermissionMode);

  const selectedIds = useMemo(() => reconcileSelectedPartnerIds(rawSelectedIds, selectablePartners), [rawSelectedIds, selectablePartners]);
  const leadPartner = useMemo(() => selectablePartners.find((p) => p.partnerId === selectedIds[0]), [selectablePartners, selectedIds]);
  const activeEngine: HarnessId = ov.engineOverride ?? leadPartner?.defaultHarness ?? defaultHarness;

  const applyModelPatch = useCallback((patch: UnifiedModelSelectionPatch) => {
    ov.setModelOverride(patch.modelId);
    ov.setEffortLevel(patch.effortLevel);
    ov.setUltracode(patch.ultracode);
    if (patch.fastMode !== undefined) ov.setFastMode(patch.fastMode);
    else if (patch.engine !== 'claude-code') ov.setFastMode(false);
    ov.setEngineOverride(patch.modelId === null ? null : patch.engine);
  }, [ov]);

  const actions = useHeroPartnerActions(selectablePartners, setRawSelectedIds, setModeState, ov);
  return {
    partners, defaultHarness, selectablePartners, engineOverride: ov.engineOverride,
    mode, selectedIds, setRawSelectedIds, leadPartner, replyMode, setReplyMode, activeEngine,
    modelOverride: ov.modelOverride, effortLevel: ov.effortLevel, ultracode: ov.ultracode, fastMode: ov.fastMode,
    permissionMode: ov.permissionMode, setPermissionMode: ov.selectPermissionMode,
    resetPermissionMode: ov.resetPermissionMode,
    launchSummary: resolveHeroLaunchSummary(leadPartner, activeEngine),
    applyModelPatch, ...actions,
  };
}

export interface HeroCreatePayloadSelection {
  readonly engineOverride: HarnessId | null;
  readonly selectedIds: readonly string[];
  readonly selectablePartners: readonly RegisteredPartnerRecord[];
  readonly defaultHarness: HarnessId;
  readonly modelOverride: string | null;
  readonly effortLevel: EffortLevel;
  readonly ultracode: boolean;
  readonly fastMode?: boolean;
  readonly replyMode: GroupReplyMode;
  readonly permissionMode: PermissionMode;
  readonly availableSkillIds?: readonly string[];
  readonly ephemeral?: boolean;
}

export function buildHeroCreateAndSendPayload(
  content: string,
  selection: HeroCreatePayloadSelection,
  cwd: string,
  attachments: readonly ImageAttachment[],
  meta?: Record<string, unknown>,
) {
  const spec = resolveHeroSubmissionSpec({
    engineOverride: selection.engineOverride,
    selectedPartnerIds: selection.selectedIds,
    partners: selection.selectablePartners,
    defaultHarness: selection.defaultHarness,
    modelOverride: selection.modelOverride,
    effortLevel: selection.effortLevel,
    ultracode: selection.ultracode,
    ...(selection.fastMode !== undefined ? { fastMode: selection.fastMode } : {}),
  });
  const isGroup = spec.members.length >= 2;
  const requestedSkills = selection.availableSkillIds
    ? extractRequestedSkillsFromText(content, selection.availableSkillIds)
    : [];
  const resolvedMeta = selection.ephemeral ? { ...(meta ?? {}), ephemeral: true } : meta;
  return {
    content,
    members: spec.members,
    kind: isGroup ? ('group' as const) : ('dm' as const),
    replyMode: isGroup ? selection.replyMode : ('all' as const),
    cwd,
    mentions: extractMentionsFromText(content, selection.selectedIds),
    ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(resolvedMeta && Object.keys(resolvedMeta).length > 0 ? { meta: resolvedMeta } : {}),
    defaultHarness: spec.activeEngine,
    harness: spec.activeEngine,
    modelOverride: spec.modelOverride,
    effortLevel: spec.effortLevel,
    ultracode: spec.ultracode,
    ...(spec.fastMode !== undefined ? { fastMode: spec.fastMode } : {}),
    permissionMode: selection.permissionMode,
  };
}

function shouldProvisionNewWorktree(worktree: HeroWorktreeController): boolean {
  return Boolean(worktree.gitStatus?.isGitRepo && worktree.isolateWithWorktree && !worktree.selectedWorktree);
}

function useHeroSubmitAction(params: {
  draft: string; attachments: readonly ImageAttachment[]; clearAttachments: () => void;
  selection: ReturnType<typeof useHeroRuntimeAndModeState>; availableSkillIds: readonly string[];
  cwd: string; daemonBaseUrl: string; worktree: HeroWorktreeController;
  setDraft: (v: string) => void; setCursorPos: (v: number) => void; closePopover: () => void;
}) {
  const { draft, attachments, clearAttachments, selection, availableSkillIds, cwd, daemonBaseUrl, worktree, setDraft, setCursorPos, closePopover } = params;
  const [submitting, setSubmitting] = useState(false);
  const [provisioningWorktree, setProvisioningWorktree] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [ephemeral, setEphemeral] = useState(false);
  const toggleEphemeral = useCallback(() => setEphemeral((v) => !v), []);

  const handleSubmit = useCallback(async () => {
    const content = draft.trim();
    if ((!content && attachments.length === 0) || submitting || selection.selectedIds.length === 0) return;
    setSubmitting(true);
    setSubmitError(null);
    closePopover();
    if (shouldProvisionNewWorktree(worktree)) setProvisioningWorktree(true);
    try {
      const target = await resolveHeroWorktreeLaunchTarget({
        baseCwd: cwd, content, project: worktree.matchedProject, gitStatus: worktree.gitStatus,
        isolateWithWorktree: worktree.isolateWithWorktree, sourceBranch: worktree.sourceBranch,
        selectedWorktreePath: worktree.selectedWorktree ? worktree.selectedWorktree.path : null, baseUrl: daemonBaseUrl,
      });
      setProvisioningWorktree(false);
      await daemonStore.createAndSend(
        buildHeroCreateAndSendPayload(content, { ...selection, availableSkillIds, ephemeral }, target.cwd, attachments, target.meta),
      );
      composerDraftPersistence.clearDraftNow(HOME_DRAFT_SCOPE);
      clearAttachments(); setDraft(''); setCursorPos(0); selection.resetPermissionMode(); setEphemeral(false);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : i18n.t('home:composer.createFailed'));
    } finally {
      setProvisioningWorktree(false);
      setSubmitting(false);
    }
  }, [draft, attachments, clearAttachments, submitting, selection, availableSkillIds, ephemeral, cwd, daemonBaseUrl, worktree, setDraft, setCursorPos, closePopover]);

  return { submitting, provisioningWorktree, submitError, setSubmitError, handleSubmit, ephemeral, setEphemeral, toggleEphemeral };
}

function buildHeroMentionCandidates(
  partners: readonly RegisteredPartnerRecord[],
  selectedIds: readonly string[],
): MentionCandidate[] {
  return partners.map((p) => ({
    id: p.partnerId,
    label: p.name,
    subtitle: selectedIds.includes(p.partnerId) ? i18n.t('home:composer.mentionSelected') : p.description || `@${p.partnerId}`,
  }));
}

function canSubmitHeroComposer(draft: string, attachmentCount: number, selectedCount: number, submitting: boolean): boolean {
  return (draft.trim().length > 0 || attachmentCount > 0) && selectedCount > 0 && !submitting;
}

function useHeroDraftPickers(params: {
  draft: string;
  cursorPos: number;
  selection: ReturnType<typeof useHeroRuntimeAndModeState>;
  availableSkills: ReturnType<typeof useSyncedDiscoveredSkills>;
  textareaRef: RefObject<ComposerEditorElement | null>;
  updateDraft: (nextText: string, nextCursor?: number) => void;
}) {
  const { draft, cursorPos, selection, availableSkills, textareaRef, updateDraft } = params;
  const mentionCandidates = useMemo(
    () => buildHeroMentionCandidates(selection.selectablePartners, selection.selectedIds),
    [selection.selectablePartners, selection.selectedIds],
  );
  const mentionPicker = useMentionPicker({
    draft, cursorPos, candidates: mentionCandidates,
    isGroupChat: selection.selectedIds.length >= 2 || selection.selectablePartners.length >= 2,
    textareaRef, onUpdateDraft: updateDraft, onPickedCandidate: (c) => selection.ensureIncluded(c.id),
  });
  const skillPalette = useInlineSkillPalette({
    draft, cursorPos, mentionPickerOpen: mentionPicker.pickerOpen, skills: availableSkills, textareaRef, updateDraft,
  });
  const { insertMentionTrigger } = useTriggerInserter(draft, cursorPos, textareaRef, updateDraft);
  const pickerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => mentionPicker.handleKeyDown(e) || skillPalette.handleKeyDown(e),
    [mentionPicker.handleKeyDown, skillPalette.handleKeyDown],
  );
  return { mentionCandidates, mentionPicker, skillPalette, insertMentionTrigger, pickerKeyDown };
}

export function useHeroComposerState() {
  const workspace = useHeroWorkspaceState();
  const selection = useHeroRuntimeAndModeState();
  const textareaRef = useRef<ComposerEditorHandle | null>(null);
  const [draft, setDraft] = useState(() => composerDraftPersistence.getDraft(HOME_DRAFT_SCOPE));
  const [cursorPos, setCursorPos] = useState(0);
  const [activePopover, setActivePopover] = useState<ActiveHeroPopover>(null);
  const closePopover = useCallback(() => setActivePopover(null), []);
  const togglePopover = useCallback((t: Exclude<ActiveHeroPopover, null>) => setActivePopover((p) => (p === t ? null : t)), []);
  const ime = useImeComposition(draft.length, setCursorPos);
  const imageAttachments = useImageAttachments();

  useAutoResizeTextarea(textareaRef, draft, 200);
  const worktree = useHeroWorktreeController({ cwd: workspace.cwd, daemonBaseUrl: workspace.daemonBaseUrl });
  const availableSkills = useSyncedDiscoveredSkills(workspace.cwd, selection.selectedIds[0]);
  const availableSkillIds = useMemo(() => availableSkills.map((s) => s.id), [availableSkills]);
  const submit = useHeroSubmitAction({
    draft, attachments: imageAttachments.attachments, clearAttachments: imageAttachments.clearAttachments,
    selection, availableSkillIds, cwd: workspace.cwd, daemonBaseUrl: workspace.daemonBaseUrl, worktree,
    setDraft, setCursorPos, closePopover,
  });
  const updateDraft = useCallback((nextText: string, nextCursor?: number) => {
    submit.setSubmitError(null);
    setDraft(nextText);
    composerDraftPersistence.scheduleDraft(HOME_DRAFT_SCOPE, nextText);
    if (nextCursor !== undefined) setCursorPos(nextCursor);
  }, [submit.setSubmitError]);
  const pickers = useHeroDraftPickers({ draft, cursorPos, selection, availableSkills, textareaRef, updateDraft });
  const handleKeyDown = useImeEnterKeyDown(pickers.pickerKeyDown, ime.composingRef, submit.handleSubmit);
  const applySuggestion = useCallback((s: StarterSuggestion) => {
    if (s.presetMode === 'group' && s.partnerIds.length >= 2) { selection.setMode('group'); selection.setRawSelectedIds(s.partnerIds); selection.setReplyMode('lead'); }
    updateDraft(s.prompt, s.prompt.length); window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [selection, updateDraft]);

  return {
    textareaRef, draft, updateDraft, setCursorPos, workspace, worktree, selection,
    availableSkills, mentionCandidates: pickers.mentionCandidates,
    mentionPicker: pickers.mentionPicker, skillPalette: pickers.skillPalette, imageAttachments,
    activePopover, togglePopover, closePopover, insertMentionTrigger: pickers.insertMentionTrigger,
    ephemeral: submit.ephemeral, setEphemeral: submit.setEphemeral, toggleEphemeral: submit.toggleEphemeral,
    submitting: submit.submitting, provisioningWorktree: submit.provisioningWorktree,
    submitError: submit.submitError, dismissError: () => submit.setSubmitError(null),
    canSend: canSubmitHeroComposer(draft, imageAttachments.attachments.length, selection.selectedIds.length, submit.submitting),
    handleSubmit: submit.handleSubmit, handleKeyDown, applySuggestion,
    handleCompositionStart: ime.handleCompositionStart, handleCompositionEnd: ime.handleCompositionEnd,
  };
}
