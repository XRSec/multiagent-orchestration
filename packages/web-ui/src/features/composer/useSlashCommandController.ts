/**
 * Purpose: Slash command & inline skill palette state, keyboard navigation, and selection controller for ComposerBar & HeroComposer.
 * Context: Extracted from ComposerBar.tsx to keep composer components compact and <= 500 lines.
 * Exports/Usage: Export useSlashCommandController, useInlineSkillPalette, and useSyncedDiscoveredSkills.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../types/index.ts, ../chat/conversationExport.ts, ./composerModel.ts, ./composerSkills.ts.
 */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { toScopeKey, type DiscoveredSkillSummary } from '../../types/index.ts';
import type { ComposerEditorElement } from './composerEditorHandle.ts';
import {
  buildConversationExportFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatConversationMarkdown,
} from '../chat/conversationExport.ts';
import { COMPOSER_SLASH_COMMANDS, type SlashCommandItem } from './composerModel.ts';
import {
  detectInlineSlashQuery,
  filterSlashPaletteEntries,
  mergeAvailableComposerSkills,
  replaceInlineSlashQuery,
  type FilteredSlashPaletteEntries,
  type InlineSlashQueryMatch,
  type SlashPaletteFlatItem,
} from './composerSkills.ts';
import type { useComposerState } from './useComposerState.ts';

const EMPTY_PALETTE_ENTRIES: FilteredSlashPaletteEntries = { commands: [], skills: [], flatItems: [] };

function executeExportCommand(
  conversationId: string,
  threadId: string | null,
  setSlashNotice: (msg: string | null) => void,
): void {
  const storeState = daemonStore.getState();
  const conv = storeState.conversations.find((c) => c.id === conversationId);
  if (!conv) return;
  const messages = storeState.messagesByScope[toScopeKey(conversationId, threadId)] ?? [];
  const md = formatConversationMarkdown({ conversation: conv, messages, partners: storeState.partners });
  downloadMarkdownFile(buildConversationExportFilename(conv.title, conv.id), md);
  void copyMarkdownToClipboard(md);
  setSlashNotice(i18n.t('composer:slashNotice.exportedMarkdown'));
}

async function executeSlashCommandAction(params: {
  item: SlashCommandItem;
  conversationId: string;
  threadId: string | null;
  state: ReturnType<typeof useComposerState>;
  setSlashNotice: (msg: string | null) => void;
}): Promise<void> {
  const { item, conversationId, threadId, state, setSlashNotice } = params;
  if (item.id === 'clear') {
    state.updateDraft('', 0);
    state.textareaRef.current?.focus();
    return;
  }
  if (item.id === 'learn' || item.id === 'btw') {
    const prefix = `${item.command} `;
    state.updateDraft(prefix, prefix.length);
    window.requestAnimationFrame(() => {
      state.textareaRef.current?.focus();
      state.textareaRef.current?.setSelectionRange(prefix.length, prefix.length);
    });
    return;
  }
  state.updateDraft('', 0);
  if (item.id === 'compact') {
    try {
      const res = await daemonStore.compactBlackboard(conversationId);
      setSlashNotice(i18n.t('composer:slashNotice.compacted', { count: res.archivedCount }));
    } catch (err) {
      setSlashNotice(err instanceof Error ? err.message : i18n.t('composer:slashNotice.compactError'));
    }
    return;
  }
  if (item.id === 'export') executeExportCommand(conversationId, threadId, setSlashNotice);
}

function moveSlashSelection(
  event: KeyboardEvent<HTMLElement>,
  count: number,
  setActiveIndex: (updater: (prev: number) => number) => void,
): boolean {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return false;
  event.preventDefault();
  const delta = event.key === 'ArrowDown' ? 1 : -1;
  setActiveIndex((prev) => (prev + delta + count) % count);
  return true;
}

function handleSlashConfirmOrDismissKey(
  event: KeyboardEvent<HTMLElement>,
  flatItems: readonly SlashPaletteFlatItem[],
  activeIndex: number,
  onSelectFlatItem: (item: SlashPaletteFlatItem) => void,
  setDismissed: (value: boolean) => void,
): boolean {
  if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
    event.preventDefault();
    const chosen = flatItems[activeIndex] ?? flatItems[0];
    if (chosen) onSelectFlatItem(chosen);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    setDismissed(true);
    return true;
  }
  return false;
}

function handleSlashPaletteKeyDown(
  event: KeyboardEvent<HTMLElement>,
  flatItems: readonly SlashPaletteFlatItem[],
  activeIndex: number,
  setActiveIndex: (updater: (prev: number) => number) => void,
  onSelectFlatItem: (item: SlashPaletteFlatItem) => void,
  setDismissed: (value: boolean) => void,
): boolean {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
  if (moveSlashSelection(event, flatItems.length, setActiveIndex)) return true;
  return handleSlashConfirmOrDismissKey(event, flatItems, activeIndex, onSelectFlatItem, setDismissed);
}

export function useSyncedDiscoveredSkills(cwd?: string, partnerId?: string): DiscoveredSkillSummary[] {
  const discoveredSkills = useDaemonStore((s) => s.discoveredSkills);
  const capabilitySkills = useDaemonStore((s) => s.capabilities.skills);

  useEffect(() => {
    void daemonStore.loadDiscoveredSkills({ cwd, partnerId }).catch(() => undefined);
  }, [cwd, partnerId]);

  return useMemo(
    () => mergeAvailableComposerSkills(discoveredSkills, capabilitySkills),
    [discoveredSkills, capabilitySkills],
  );
}

function useInlineSkillSelector(params: {
  draft: string;
  slashMatch: InlineSlashQueryMatch | null;
  textareaRef: RefObject<ComposerEditorElement | null>;
  updateDraft: (nextText: string, nextCursorPos?: number) => void;
  setDismissed: (value: boolean) => void;
}) {
  const { draft, slashMatch, textareaRef, updateDraft, setDismissed } = params;
  return useCallback((skill: DiscoveredSkillSummary) => {
    if (!slashMatch) return;
    const { nextText, nextCursorPos } = replaceInlineSlashQuery(draft, slashMatch, skill.id);
    setDismissed(true);
    updateDraft(nextText, nextCursorPos);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCursorPos, nextCursorPos);
    });
  }, [draft, slashMatch, textareaRef, updateDraft, setDismissed]);
}

export function useInlineSkillPalette(params: {
  draft: string;
  cursorPos: number;
  mentionPickerOpen: boolean;
  skills: readonly DiscoveredSkillSummary[];
  textareaRef: RefObject<ComposerEditorElement | null>;
  updateDraft: (nextText: string, nextCursorPos?: number) => void;
}) {
  const { draft, cursorPos, mentionPickerOpen, skills, textareaRef, updateDraft } = params;
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const slashMatch = useMemo(
    () => (mentionPickerOpen ? null : detectInlineSlashQuery(draft, cursorPos)),
    [draft, cursorPos, mentionPickerOpen],
  );
  const entries = useMemo(
    () => (slashMatch && !dismissed ? filterSlashPaletteEntries(slashMatch.query, false, [], skills) : EMPTY_PALETTE_ENTRIES),
    [slashMatch, dismissed, skills],
  );
  const paletteOpen = entries.flatItems.length > 0;

  useEffect(() => { setDismissed(false); setActiveIndex(0); }, [slashMatch?.triggerIndex, slashMatch?.query]);

  const selectSkill = useInlineSkillSelector({ draft, slashMatch, textareaRef, updateDraft, setDismissed });
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (!paletteOpen) return false;
    return handleSlashPaletteKeyDown(
      event,
      entries.flatItems,
      activeIndex,
      setActiveIndex,
      (chosen) => { if (chosen.kind === 'skill') selectSkill(chosen.skill); },
      setDismissed,
    );
  }, [paletteOpen, entries.flatItems, activeIndex, selectSkill]);

  return {
    paletteOpen,
    filteredSkills: entries.skills,
    activeIndex,
    setActiveIndex,
    dismissPalette: () => setDismissed(true),
    selectSkill,
    handleKeyDown,
  };
}

function useSlashNoticeState() {
  const [slashNotice, setSlashNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!slashNotice) return;
    const timer = window.setTimeout(() => setSlashNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [slashNotice]);
  return { slashNotice, setSlashNotice, dismissSlashNotice: () => setSlashNotice(null) };
}

function useSlashControllerState(conversationId: string, state: ReturnType<typeof useComposerState>) {
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId));
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const availableSkills = useSyncedDiscoveredSkills(
    conversation?.cwd || defaultCwd || undefined,
    conversation?.dedicatedPartnerId || (conversation?.members.find((m) => m.role === 'lead') ?? conversation?.members[0])?.partnerId || undefined,
  );
  const slashMatch = useMemo(
    () => (state.mentionPicker.pickerOpen ? null : detectInlineSlashQuery(state.draft, state.cursorPos)),
    [state.draft, state.cursorPos, state.mentionPicker.pickerOpen],
  );
  const entries = useMemo(
    () => (slashMatch && !dismissed
      ? filterSlashPaletteEntries(slashMatch.query, slashMatch.isStartOfInput, COMPOSER_SLASH_COMMANDS, availableSkills)
      : EMPTY_PALETTE_ENTRIES),
    [slashMatch, dismissed, availableSkills],
  );
  useEffect(() => { setDismissed(false); setActiveIndex(0); }, [slashMatch?.triggerIndex, slashMatch?.query]);
  return { dismissed, setDismissed, activeIndex, setActiveIndex, slashMatch, entries, paletteOpen: entries.flatItems.length > 0 };
}

export function useSlashCommandController(
  conversationId: string,
  threadId: string | null,
  state: ReturnType<typeof useComposerState>,
) {
  const notice = useSlashNoticeState();
  const ctrl = useSlashControllerState(conversationId, state);

  const executeCommand = useCallback((item: SlashCommandItem) => {
    ctrl.setDismissed(true);
    return executeSlashCommandAction({ item, conversationId, threadId, state, setSlashNotice: notice.setSlashNotice });
  }, [conversationId, threadId, state, ctrl.setDismissed, notice.setSlashNotice]);

  const selectSkill = useInlineSkillSelector({
    draft: state.draft, slashMatch: ctrl.slashMatch, textareaRef: state.textareaRef, updateDraft: state.updateDraft, setDismissed: ctrl.setDismissed,
  });

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    const onSelectItem = (chosen: SlashPaletteFlatItem) => {
      if (chosen.kind === 'command') void executeCommand(chosen.command);
      else selectSkill(chosen.skill);
    };
    if (ctrl.paletteOpen && handleSlashPaletteKeyDown(event, ctrl.entries.flatItems, ctrl.activeIndex, ctrl.setActiveIndex, onSelectItem, ctrl.setDismissed)) {
      return;
    }
    state.handleKeyDown(event);
  }, [ctrl.paletteOpen, ctrl.entries.flatItems, ctrl.activeIndex, ctrl.setActiveIndex, ctrl.setDismissed, executeCommand, selectSkill, state]);

  return {
    paletteOpen: ctrl.paletteOpen,
    filteredCommands: ctrl.entries.commands,
    filteredSkills: ctrl.entries.skills,
    activeIndex: ctrl.activeIndex,
    setActiveIndex: ctrl.setActiveIndex,
    slashNotice: notice.slashNotice,
    dismissSlashNotice: notice.dismissSlashNotice,
    dismissPalette: () => ctrl.setDismissed(true),
    executeCommand,
    selectSkill,
    handleKeyDown,
  };
}
