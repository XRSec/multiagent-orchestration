/**
 * Purpose: Cindy 8px multiline ComposerBar with docked LiveChecklistDock, @mention picker, reply quote, and Send/Stop beam.
 * Context: Reusable across main conversation timeline (threadId=null) and isolated Topic Thread drawers.
 * Exports/Usage: Export ComposerBar and ComposerBarProps from './ComposerBar.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./useComposerState.ts, ./composerModel.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, CornerDownRight, Terminal, X } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  readConversationRuntime,
  toScopeKey,
  type ConversationRecord,
  type MessageDeliveryMode,
  type MessageDispatchResult,
  type ReplyQuoteTarget,
} from '../../types/index.ts';
import {
  buildConversationExportFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatConversationMarkdown,
} from '../chat/conversationExport.ts';
import { PermissionModePopover, useDismissiblePopover } from '../home/HeroToolbarPopovers.tsx';
import { PERMISSION_MODE_ICONS, PERMISSION_MODE_META, UnifiedModelSelector } from '../model-selector/index.ts';
import { AttachmentStrip } from './AttachmentStrip.tsx';
import { ComposerAddButton } from './ComposerAddButton.tsx';
import { ComposerQueueEditBanner } from './ComposerQueueEditBanner.tsx';
import { ComposerQueuePanel } from './ComposerQueuePanel.tsx';
import { ComposerSendButton } from './ComposerSendButton.tsx';
import { MentionPicker } from './MentionPicker.tsx';
import { RunningControlBar } from './RunningControlBar.tsx';
import { SlashCommandPalette } from './SlashCommandPalette.tsx';
import {
  COMPOSER_SLASH_COMMANDS,
  detectActiveSlashQuery,
  filterSlashCommands,
  formatDispatchBadgeLabel,
  resolveComposerSendCopy,
  resolveConversationLeadHarness,
  resolveConversationPermissionMode,
  type SlashCommandItem,
} from './composerModel.ts';
import { useComposerState } from './useComposerState.ts';
import './composer.css';
import './composerMobile.css';

export interface ComposerBarProps {
  conversationId: string;
  threadId?: string | null;
  compact?: boolean;
  placeholder?: string;
}

const DISPATCH_TONE: Record<MessageDispatchResult['action'], BadgeTone> = {
  woken: 'ok',
  steered: 'thinking',
  queued: 'warn',
  skipped: 'neutral',
};

function ReplyQuoteBanner({ target, onClear }: { target: ReplyQuoteTarget; onClear: () => void }) {
  const senderLabel = target.senderKind === 'user' ? '用户' : `@${target.senderId}`;
  return (
    <div className="mbot-composer-reply" data-testid="reply-quote-banner">
      <div className="mbot-composer-reply__main">
        <CornerDownRight size={12} aria-hidden="true" className="mbot-composer-reply__icon" />
        <Badge tone="info" size="xs" mono>回复 {senderLabel}</Badge>
        <span className="mbot-composer-reply__text">{target.excerpt}</span>
      </div>
      <Button variant="ghost" size="xs" iconOnly aria-label="取消引用回复" onClick={onClear}>
        <X size={12} />
      </Button>
    </div>
  );
}

function ComposerRuntimeSelectorSlot({ conversation }: { conversation: ConversationRecord | undefined }) {
  const partners = useDaemonStore((s) => s.partners);
  if (!conversation) return null;
  const rtCfg = readConversationRuntime(conversation);
  const leadMember = conversation.members[0];
  const leadPartner = leadMember ? partners.find((p) => p.partnerId === leadMember.partnerId) : undefined;
  const leadHarness = rtCfg.harness ?? leadMember?.harness ?? leadPartner?.defaultHarness ?? 'agy';
  const partnerDefaultModel = leadPartner?.defaultModel?.trim() || leadPartner?.model?.trim() || '';
  const inheritLabel = partnerDefaultModel ? `默认 · ${partnerDefaultModel}` : '跟随默认';

  return (
    <UnifiedModelSelector
      compact
      placement="top"
      align="right"
      engine={leadHarness}
      engineFilter="all"
      modelId={rtCfg.modelOverride}
      effortLevel={rtCfg.effortLevel}
      ultracode={rtCfg.ultracode}
      inheritTriggerLabel={inheritLabel}
      onChange={(next) => {
        void daemonStore.patchConversationRuntime(conversation.id, {
          modelOverride: next.modelId,
          effortLevel: next.effortLevel,
          ultracode: next.ultracode,
          harness: next.engine,
        });
      }}
    />
  );
}

function ComposerPermissionPill({ conversation }: { conversation: ConversationRecord }) {
  const partners = useDaemonStore((s) => s.partners);
  const [open, setOpen] = useState(false);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismissiblePopover(open ? 'permission' : null, slotRef, close);

  const leadMember = conversation.members[0];
  const leadPartner = leadMember ? partners.find((p) => p.partnerId === leadMember.partnerId) : undefined;
  const currentPermissionMode = resolveConversationPermissionMode(conversation, leadPartner);
  const PermIcon = PERMISSION_MODE_ICONS[currentPermissionMode];
  const permMeta = PERMISSION_MODE_META[currentPermissionMode];
  const pillClass = `mbot-composer-perm-pill${open ? ' mbot-composer-perm-pill--open' : ''}${currentPermissionMode === 'bypass' ? ' mbot-composer-perm-pill--bypass' : ''}`;

  return (
    <div ref={slotRef} className="mbot-composer-perm-slot">
      {open ? (
        <PermissionModePopover
          value={currentPermissionMode}
          onSelect={(nextMode) => {
            setOpen(false);
            void daemonStore.patchConversationRuntime(conversation.id, { permissionMode: nextMode });
          }}
        />
      ) : null}
      <button
        type="button"
        className={pillClass}
        aria-expanded={open}
        aria-label={`切换会话工具权限模式：${permMeta.label}`}
        title={permMeta.label}
        onClick={() => setOpen((prev) => !prev)}
      >
        <PermIcon size={13} aria-hidden="true" />
        <span className="mbot-composer-perm-pill__label">{permMeta.short}</span>
        <ChevronDown size={11} className="mbot-composer-perm-pill__caret" aria-hidden="true" />
      </button>
    </div>
  );
}

function ComposerMetaRow({
  conversation,
  compact,
  state,
}: {
  conversation: ConversationRecord | undefined;
  compact: boolean;
  state: ReturnType<typeof useComposerState>;
}) {
  const hasDraftText = state.draft.trim().length > 0;
  return (
    <div className="mbot-composer-meta">
      <ComposerAddButton
        size="sm"
        attachmentCount={state.imageAttachments.attachments.length}
        onFileInput={state.imageAttachments.handleFileInput}
        onInsertMention={state.insertMentionTrigger}
        extraActions={[
          {
            id: 'slash',
            label: '/ 快捷指令',
            subtitle: hasDraftText ? '清空输入后可用 / 指令' : '打开 /compact · /learn · /export · /clear',
            icon: Terminal,
            disabled: hasDraftText,
            onSelect: state.insertSlashTrigger,
          },
        ]}
      />
      {!compact && conversation ? <ComposerPermissionPill conversation={conversation} /> : null}
      {state.detectedMentions.map((partnerId) => (
        <Badge key={`mention:${partnerId}`} tone="info" size="xs" mono>@{partnerId}</Badge>
      ))}
      {state.lastDispatches.map((dispatch) => (
        <Badge key={`dispatch:${dispatch.partnerId}`} tone={DISPATCH_TONE[dispatch.action]} size="xs" mono>
          {formatDispatchBadgeLabel(dispatch)}
        </Badge>
      ))}
    </div>
  );
}

function ComposerFooter({
  conversation,
  compact,
  canSend,
  state,
}: {
  conversation: ConversationRecord | undefined;
  compact: boolean;
  canSend: boolean;
  state: ReturnType<typeof useComposerState>;
}) {
  const partners = useDaemonStore((s) => s.partners);
  const leadHarness = resolveConversationLeadHarness(conversation, partners);
  const isRunning = state.runningTurns.length > 0;
  const isEditingQueue = Boolean(state.queueEditTarget);
  const { sendLabel } = isEditingQueue
    ? { sendLabel: '保存排队消息' }
    : resolveComposerSendCopy(isRunning, canSend, state.deliveryMode);

  return (
    <div className="mbot-composer-footer">
      <ComposerMetaRow conversation={conversation} compact={compact} state={state} />
      <div className="mbot-composer-actions">
        {!compact ? <ComposerRuntimeSelectorSlot conversation={conversation} /> : null}
        <ComposerSendButton
          canSend={canSend}
          sending={state.sending}
          isRunning={isRunning}
          aborting={state.abortingIds.length > 0}
          sendLabel={sendLabel}
          stopLabel="停止当前运行中的伙伴"
          engine={leadHarness}
          deliveryMode={state.deliveryMode}
          onSelectDeliveryMode={isEditingQueue ? undefined : state.setDeliveryMode}
          onSendWithMode={isEditingQueue ? undefined : (mode) => void state.handleSendWithMode(mode)}
          onInterruptAndSend={isEditingQueue ? undefined : () => void state.handleInterruptAndSend()}
          onSend={() => void state.handleSend()}
          onStop={() => void state.handleAbortAllRunning()}
        />
      </div>
    </div>
  );
}

function ComposerInputField({
  state,
  compact,
  placeholder,
  onKeyDown,
}: {
  state: ReturnType<typeof useComposerState>;
  compact: boolean;
  placeholder: string;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  return (
    <textarea
      ref={state.textareaRef}
      className="mbot-composer-textarea"
      rows={compact ? 1 : 2}
      value={state.draft}
      placeholder={placeholder}
      aria-label="消息输入框"
      onChange={(e) => state.updateDraft(e.target.value, e.target.selectionStart ?? e.target.value.length)}
      onClick={(e) => state.setCursorPos(e.currentTarget.selectionStart ?? state.draft.length)}
      onKeyUp={(e) => state.setCursorPos(e.currentTarget.selectionStart ?? state.draft.length)}
      onKeyDown={onKeyDown}
      onPaste={state.imageAttachments.handlePaste}
      onCompositionStart={state.handleCompositionStart}
      onCompositionEnd={state.handleCompositionEnd}
    />
  );
}

interface ComposerSurfaceProps {
  conversation: ConversationRecord | undefined;
  state: ReturnType<typeof useComposerState>;
  compact: boolean;
  placeholder: string;
  slashNotice: string | null;
  onDismissSlashNotice: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}

function ComposerNoticeBanner({
  slashNotice,
  sendError,
  onDismissSlashNotice,
  onDismissSendError,
}: {
  slashNotice: string | null;
  sendError: string | null;
  onDismissSlashNotice: () => void;
  onDismissSendError: () => void;
}) {
  return (
    <>
      {slashNotice ? (
        <div className="mbot-composer-error" role="status" style={{ color: 'var(--status-ok)', backgroundColor: 'var(--status-ok-soft)' }}>
          <span>{slashNotice}</span>
          <Button variant="ghost" size="xs" iconOnly aria-label="关闭提示" onClick={onDismissSlashNotice}><X size={12} /></Button>
        </div>
      ) : null}
      {sendError ? (
        <div className="mbot-composer-error" role="alert">
          <span>{sendError}</span>
          <Button variant="ghost" size="xs" iconOnly aria-label="关闭错误提示" onClick={onDismissSendError}><X size={12} /></Button>
        </div>
      ) : null}
    </>
  );
}

function ComposerSurface(p: ComposerSurfaceProps) {
  const { state, compact } = p;
  const hasText = state.draft.trim().length > 0;
  const canSend = (state.queueEditTarget ? hasText : (hasText || state.imageAttachments.attachments.length > 0)) && !state.sending;
  const boxClass = compact ? 'mbot-composer-box mbot-composer-box--compact' : 'mbot-composer-box';
  return (
    <div className={boxClass} onDragOver={state.imageAttachments.handleDragOver} onDrop={state.imageAttachments.handleDrop}>
      {state.queueEditTarget ? (
        <ComposerQueueEditBanner
          target={state.queueEditTarget}
          canSave={hasText}
          busy={state.sending}
          onPullToDraft={() => void state.pullBackQueueEditToDraft()}
          onCancel={state.cancelQueueEdit}
          onSave={() => void state.saveQueueEdit()}
        />
      ) : null}
      {state.replyTarget ? <ReplyQuoteBanner target={state.replyTarget} onClear={state.clearReplyTarget} /> : null}
      <RunningControlBar runningTurns={state.runningTurns} abortingSessionIds={state.abortingIds} onAbortSession={(id) => void state.handleAbortSession(id)} />
      <AttachmentStrip
        attachments={state.imageAttachments.attachments}
        error={state.imageAttachments.error}
        onRemove={state.imageAttachments.removeAttachment}
        onDismissError={state.imageAttachments.clearError}
      />
      <ComposerInputField state={state} compact={compact} placeholder={p.placeholder} onKeyDown={p.onKeyDown} />
      <ComposerNoticeBanner slashNotice={p.slashNotice} sendError={state.sendError} onDismissSlashNotice={p.onDismissSlashNotice} onDismissSendError={state.dismissError} />
      <ComposerFooter conversation={p.conversation} compact={compact} canSend={canSend} state={state} />
    </div>
  );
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
      setSlashNotice(`已沉淀归档 ${res.archivedCount} 条热事件`);
    } catch (err) {
      setSlashNotice(err instanceof Error ? err.message : '黑板归档失败');
    }
    return;
  }
  if (item.id === 'export') {
    const storeState = daemonStore.getState();
    const conv = storeState.conversations.find((c) => c.id === conversationId);
    if (!conv) return;
    const messages = storeState.messagesByScope[toScopeKey(conversationId, threadId)] ?? [];
    const md = formatConversationMarkdown({ conversation: conv, messages, partners: storeState.partners });
    downloadMarkdownFile(buildConversationExportFilename(conv.title, conv.id), md);
    void copyMarkdownToClipboard(md);
    setSlashNotice('已导出对话 Markdown');
  }
}

function handleSlashPaletteKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  filteredCommands: readonly SlashCommandItem[],
  activeIndex: number,
  setActiveIndex: (updater: (prev: number) => number) => void,
  executeCommand: (item: SlashCommandItem) => Promise<void>,
  setDismissed: (value: boolean) => void,
): boolean {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setActiveIndex((p) => (p + 1) % filteredCommands.length);
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    setActiveIndex((p) => (p - 1 + filteredCommands.length) % filteredCommands.length);
    return true;
  }
  if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
    event.preventDefault();
    const chosen = filteredCommands[activeIndex] ?? filteredCommands[0];
    if (chosen) void executeCommand(chosen);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    setDismissed(true);
    return true;
  }
  return false;
}

function useSlashCommandController(
  conversationId: string,
  threadId: string | null,
  state: ReturnType<typeof useComposerState>,
) {
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [slashNotice, setSlashNotice] = useState<string | null>(null);

  const slashQuery = useMemo(
    () => (state.mentionPicker.pickerOpen ? null : detectActiveSlashQuery(state.draft, state.draft.length)),
    [state.draft, state.mentionPicker.pickerOpen],
  );
  const filteredCommands = useMemo(
    () => (slashQuery && !dismissed ? filterSlashCommands(COMPOSER_SLASH_COMMANDS, slashQuery.query) : []),
    [slashQuery, dismissed],
  );
  const paletteOpen = filteredCommands.length > 0;

  useEffect(() => { setDismissed(false); setActiveIndex(0); }, [state.draft]);
  useEffect(() => {
    if (!slashNotice) return;
    const timer = window.setTimeout(() => setSlashNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [slashNotice]);

  const executeCommand = useCallback((item: SlashCommandItem) => {
    setDismissed(true);
    return executeSlashCommandAction({ item, conversationId, threadId, state, setSlashNotice });
  }, [conversationId, threadId, state]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (paletteOpen && handleSlashPaletteKeyDown(event, filteredCommands, activeIndex, setActiveIndex, executeCommand, setDismissed)) {
      return;
    }
    state.handleKeyDown(event);
  }, [paletteOpen, filteredCommands, activeIndex, executeCommand, state]);

  return {
    paletteOpen, filteredCommands, activeIndex, setActiveIndex, slashNotice,
    dismissSlashNotice: () => setSlashNotice(null), dismissPalette: () => setDismissed(true),
    executeCommand, handleKeyDown,
  };
}

export function ComposerBar({
  conversationId,
  threadId = null,
  compact = false,
  placeholder = '输入消息，@ 点名伙伴 · / 快捷指令 · Enter 发送 · Shift+Enter 换行',
}: ComposerBarProps) {
  const state = useComposerState({ conversationId, threadId, compact });
  const slash = useSlashCommandController(conversationId, threadId, state);
  const conversation = useDaemonStore((s) => (threadId === null ? s.conversations.find((c) => c.id === conversationId) : undefined));
  return (
    <div className="mbot-composer-wrap">
      {state.mentionPicker.pickerOpen ? (
        <MentionPicker candidates={state.mentionPicker.filteredCandidates} activeIndex={state.mentionPicker.activeIndex} onSelect={state.mentionPicker.selectCandidate} onHoverIndex={state.mentionPicker.setActiveIndex} onDismiss={state.mentionPicker.dismiss} />
      ) : null}
      {slash.paletteOpen ? (
        <SlashCommandPalette commands={slash.filteredCommands} activeIndex={slash.activeIndex} onSelect={(cmd) => void slash.executeCommand(cmd)} onHoverIndex={slash.setActiveIndex} onDismiss={slash.dismissPalette} />
      ) : null}
      <ComposerQueuePanel conversationId={conversationId} threadId={threadId} compact={compact} />
      <ComposerSurface conversation={conversation} state={state} compact={compact} placeholder={placeholder} slashNotice={slash.slashNotice} onDismissSlashNotice={slash.dismissSlashNotice} onKeyDown={slash.handleKeyDown} />
    </div>
  );
}
