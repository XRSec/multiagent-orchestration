/**
 * Purpose: Cindy 8px multiline ComposerBar with docked LiveChecklistDock, @mention picker, reply quote, and Send/Stop beam.
 * Context: Reusable across main conversation timeline (threadId=null) and isolated Topic Thread drawers.
 * Exports/Usage: Export ComposerBar and ComposerBarProps from './ComposerBar.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./useComposerState.ts, ./composerModel.ts.
 */
import { useCallback, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, CornerDownRight, Terminal, X } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  isTrueMultiMemberGroupChat,
  readConversationRuntime,
  type ConversationRecord,
  type MessageDispatchResult,
  type ReplyQuoteTarget,
} from '../../types/index.ts';
import { PermissionModePopover, useDismissiblePopover } from '../home/HeroToolbarPopovers.tsx';
import { PERMISSION_MODE_ICONS, PERMISSION_MODE_META, UnifiedModelSelector } from '../model-selector/index.ts';
import { formatCatalogOrRouteLabel } from '../partners/partnerSettingsModel.ts';
import { resolveDefaultModeAvailability, type ProviderAvailabilityContext } from '../settings/providerAvailability.ts';
import { AttachmentStrip } from './AttachmentStrip.tsx';
import { ArchivedConversationBar } from './ArchivedConversationBar.tsx';
import { ComposerAddButton } from './ComposerAddButton.tsx';
import { ComposerAskQuestionDock } from './ComposerAskQuestionDock.tsx';
import { ComposerDiffCommentStrip } from './ComposerDiffCommentStrip.tsx';
import { ComposerLinkRefStrip } from './ComposerLinkRefStrip.tsx';
import { ComposerMessageEditBanner } from './ComposerMessageEditBanner.tsx';
import { ComposerQueueEditBanner } from './ComposerQueueEditBanner.tsx';
import { ComposerQueuePanel } from './ComposerQueuePanel.tsx';
import { ComposerSendButton } from './ComposerSendButton.tsx';
import { GroupWakeBar } from './GroupWakeBar.tsx';
import { MentionPicker } from './MentionPicker.tsx';
import { PendingOutboundTray } from './PendingOutboundTray.tsx';
import { PermissionFeedbackBanner } from './PermissionFeedbackBanner.tsx';
import { RunningControlBar } from './RunningControlBar.tsx';
import { SlashCommandPalette } from './SlashCommandPalette.tsx';
import {
  doesHarnessSupportSteer,
  resolveFooterSendControls,
} from './steerCapabilityGate.ts';
import {
  filterVisibleComposerDispatches,
  formatDispatchBadgeLabel,
  resolveConversationLeadHarness,
  resolveConversationPermissionMode,
} from './composerModel.ts';
import { removeInternalWorkbenchLinkFromDraft } from '../../utils/workbenchLinkChip.ts';
import {
  isMobileTouchComposerRuntime,
  resolveComposerEnterKeyHint,
  resolveComposerPlaceholder,
} from './mobileEnterPolicy.ts';
import { useComposerState } from './useComposerState.ts';
import { useSlashCommandController } from './useSlashCommandController.ts';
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

function useStoreAvailabilityCtx(): ProviderAvailabilityContext {
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const agyAccounts = useDaemonStore((s) => s.agyAccounts);
  const agyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const agyStatus = useDaemonStore((s) => s.enginesStatus.agy);
  return { claudeProviders, activeClaudeProviderId, agyAccounts, agyStatus, agyApiProviders };
}

function pickEffectiveDefaultModelId(
  leadPartner: { readonly defaultModel?: string | null; readonly model?: string | null } | undefined,
  defaultStartupModel: string | null | undefined,
): string {
  return leadPartner?.defaultModel?.trim() || leadPartner?.model?.trim() || defaultStartupModel?.trim() || '';
}

function resolveComposerSlotDefaults(
  conversation: ConversationRecord,
  rtCfg: ReturnType<typeof readConversationRuntime>,
) {
  const partners = useDaemonStore((s) => s.partners);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog.models);
  const defaultStartupModel = useDaemonStore((s) => s.settings.defaultStartupModel);
  const defaultHarness = useDaemonStore((s) => s.settings.defaultHarness);
  const availabilityCtx = useStoreAvailabilityCtx();
  const leadMember = conversation.members[0];
  const leadPartner = leadMember ? partners.find((p) => p.partnerId === leadMember.partnerId) : undefined;
  const fallbackHarness = rtCfg.harness ?? leadMember?.harness ?? leadPartner?.defaultHarness ?? defaultHarness;
  const effectiveDefaultModel = pickEffectiveDefaultModelId(leadPartner, defaultStartupModel);
  const defaultAvail = resolveDefaultModeAvailability({
    defaultStartupModel: effectiveDefaultModel || null,
    defaultHarness,
    smartRoutes,
    catalog: modelsCatalog,
    availabilityCtx,
  });
  const leadHarness = rtCfg.modelOverride ? fallbackHarness : defaultAvail.engine;
  const resolvedDefaultLabel = formatCatalogOrRouteLabel(effectiveDefaultModel, { smartRoutes, modelsCatalog });
  const inheritLabel = !defaultAvail.available
    ? (resolvedDefaultLabel ? `默认 · ${resolvedDefaultLabel}（模型不可用）` : '默认 · 模型不可用')
    : (resolvedDefaultLabel ? `默认 · ${resolvedDefaultLabel}` : '跟随默认');
  return { leadHarness, inheritLabel, defaultUnavailable: !defaultAvail.available };
}

function ComposerRuntimeSelectorSlot({ conversation }: { conversation: ConversationRecord | undefined }) {
  if (!conversation) return null;
  const rtCfg = readConversationRuntime(conversation);
  const { leadHarness, inheritLabel, defaultUnavailable } = resolveComposerSlotDefaults(conversation, rtCfg);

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
      defaultUnavailable={defaultUnavailable}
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
  const visibleDispatches = filterVisibleComposerDispatches(state.lastDispatches, state.runningTurns);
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
            label: hasDraftText ? '/ 技能 Skill' : '/ 快捷指令与技能',
            subtitle: hasDraftText ? '在光标处插入 / 调用技能 Skill' : '打开 /compact · /learn · /export · /clear 或技能',
            icon: Terminal,
            onSelect: state.insertSlashTrigger,
          },
        ]}
      />
      {!compact && conversation ? <ComposerPermissionPill conversation={conversation} /> : null}
      {state.detectedMentions.map((partnerId) => (
        <Badge key={`mention:${partnerId}`} tone="info" size="xs" mono>@{partnerId}</Badge>
      ))}
      {visibleDispatches.map((dispatch) => (
        <Badge key={`dispatch:${dispatch.partnerId}`} tone={DISPATCH_TONE[dispatch.action]} size="xs" mono>
          {formatDispatchBadgeLabel(dispatch)}
        </Badge>
      ))}
    </div>
  );
}

interface ComposerFooterProps {
  conversation: ConversationRecord | undefined;
  compact: boolean;
  canSend: boolean;
  supportsSteer: boolean;
  state: ReturnType<typeof useComposerState>;
}

function ComposerFooter({ conversation, compact, canSend, supportsSteer, state }: ComposerFooterProps) {
  const partners = useDaemonStore((s) => s.partners);
  const leadHarness = resolveConversationLeadHarness(conversation, partners);
  const isRunning = state.runningTurns.length > 0;
  const isQueueEdit = Boolean(state.queueEditTarget);
  const isMessageEdit = Boolean(state.messageEditTarget);
  const isEditMode = isQueueEdit || isMessageEdit;
  const { effectiveMode, steerAllowed, sendLabel, gateMode } = resolveFooterSendControls({
    draftText: state.draft, runningTurns: state.runningTurns, supportsSteer, requestedMode: state.deliveryMode,
    canSend, isQueueEdit, isMessageEdit, messageEditSubmitting: Boolean(state.messageEditTarget?.submitting),
  });

  return (
    <div className="mbot-composer-footer">
      <ComposerMetaRow conversation={conversation} compact={compact} state={state} />
      <div className="mbot-composer-actions">
        {!compact ? <ComposerRuntimeSelectorSlot conversation={conversation} /> : null}
        <ComposerSendButton
          canSend={canSend} sending={state.sending} isRunning={isRunning} aborting={state.abortingIds.length > 0}
          sendLabel={sendLabel} stopLabel="停止当前运行中的伙伴" engine={leadHarness} deliveryMode={effectiveMode}
          onSelectDeliveryMode={isEditMode ? undefined : (m) => state.setDeliveryMode(gateMode(m))}
          onSendWithMode={isEditMode ? undefined : (m) => void state.handleSendWithMode(gateMode(m))}
          onInterruptAndSend={isEditMode ? undefined : () => void state.handleInterruptAndSend()}
          onSend={() => void (state.deliveryMode === 'steer' && !steerAllowed ? state.handleSendWithMode('queue') : state.handleSend())}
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
  enterKeyHint,
  onKeyDown,
}: {
  state: ReturnType<typeof useComposerState>;
  compact: boolean;
  placeholder: string;
  enterKeyHint?: 'enter';
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  return (
    <textarea
      ref={state.textareaRef}
      className="mbot-composer-textarea"
      rows={compact ? 1 : 2}
      value={state.draft}
      placeholder={placeholder}
      enterKeyHint={enterKeyHint}
      aria-label="消息输入框"
      onChange={(e) => state.updateDraft(e.target.value, e.target.selectionStart ?? e.target.value.length)}
      onClick={(e) => state.setCursorPos(e.currentTarget.selectionStart ?? state.draft.length)}
      onKeyUp={(e) => state.setCursorPos(e.currentTarget.selectionStart ?? state.draft.length)}
      onSelect={(e) => state.setCursorPos(e.currentTarget.selectionStart ?? state.draft.length)}
      onKeyDown={onKeyDown}
      onPaste={state.imageAttachments.handlePaste}
      onCompositionStart={state.handleCompositionStart}
      onCompositionEnd={state.handleCompositionEnd}
    />
  );
}

interface ComposerSurfaceProps {
  conversationId: string;
  threadId: string | null;
  conversation: ConversationRecord | undefined;
  state: ReturnType<typeof useComposerState>;
  compact: boolean;
  placeholder: string;
  enterKeyHint?: 'enter';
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

function resolveComposerCanSend(state: ReturnType<typeof useComposerState>, hasText: boolean): boolean {
  if (state.sending || state.messageEditTarget?.submitting) return false;
  if (state.queueEditTarget || state.messageEditTarget) return hasText;
  return hasText || state.diffCommentCount > 0 || state.imageAttachments.attachments.length > 0;
}

function ComposerEditBannerSlot({ state, hasText }: { state: ReturnType<typeof useComposerState>; hasText: boolean }) {
  if (state.queueEditTarget) {
    return (
      <ComposerQueueEditBanner
        target={state.queueEditTarget}
        canSave={hasText}
        busy={state.sending}
        onPullToDraft={() => void state.pullBackQueueEditToDraft()}
        onCancel={state.cancelQueueEdit}
        onSave={() => void state.saveQueueEdit()}
      />
    );
  }
  if (state.messageEditTarget) {
    return (
      <ComposerMessageEditBanner
        target={state.messageEditTarget}
        canSubmit={hasText && !state.sending}
        onCancel={state.cancelMessageEdit}
        onSubmit={() => void state.submitMessageEdit()}
        onAbortAndResend={() => void state.abortAndResendMessageEdit()}
      />
    );
  }
  return null;
}

function ComposerSurface(p: ComposerSurfaceProps) {
  const { state, compact } = p;
  const partners = useDaemonStore((s) => s.partners);
  const supportsSteer = doesHarnessSupportSteer(resolveConversationLeadHarness(p.conversation, partners));
  const hasText = state.draft.trim().length > 0;
  const canSend = resolveComposerCanSend(state, hasText);
  const boxClass = compact ? 'mbot-composer-box mbot-composer-box--compact' : 'mbot-composer-box';
  return (
    <div className={boxClass} onDragOver={state.imageAttachments.handleDragOver} onDrop={state.imageAttachments.handleDrop}>
      <ComposerEditBannerSlot state={state} hasText={hasText} />
      <PermissionFeedbackBanner
        ticket={state.activePendingPermission}
        partnerName={state.activePendingPermissionPartnerName}
        declineOnSend={state.declinePermissionOnSend}
        onToggleDeclineOnSend={state.setDeclinePermissionOnSend}
      />
      {state.replyTarget ? <ReplyQuoteBanner target={state.replyTarget} onClear={state.clearReplyTarget} /> : null}
      <RunningControlBar runningTurns={state.runningTurns} abortingSessionIds={state.abortingIds} draftText={state.draft} supportsSteer={supportsSteer} deliveryMode={state.deliveryMode} onAbortSession={(id) => void state.handleAbortSession(id)} />
      {p.threadId === null ? <ComposerDiffCommentStrip conversationId={p.conversationId} /> : null}
      <AttachmentStrip
        attachments={state.imageAttachments.attachments}
        error={state.imageAttachments.error}
        onRemove={state.imageAttachments.removeAttachment}
        onDismissError={state.imageAttachments.clearError}
      />
      <ComposerLinkRefStrip
        draft={state.draft}
        onRemoveLink={(href) => {
          const nextDraft = removeInternalWorkbenchLinkFromDraft(state.draft, href);
          state.updateDraft(nextDraft, Math.min(state.cursorPos, nextDraft.length));
        }}
      />
      <ComposerInputField state={state} compact={compact} placeholder={p.placeholder} enterKeyHint={p.enterKeyHint} onKeyDown={p.onKeyDown} />
      <ComposerNoticeBanner slashNotice={p.slashNotice} sendError={state.sendError} onDismissSlashNotice={p.onDismissSlashNotice} onDismissSendError={state.dismissError} />
      <ComposerFooter conversation={p.conversation} compact={compact} canSend={canSend} supportsSteer={supportsSteer} state={state} />
    </div>
  );
}

export function ComposerBar({
  conversationId,
  threadId = null,
  compact = false,
  placeholder,
}: ComposerBarProps) {
  const isMobileTouch = isMobileTouchComposerRuntime();
  const resolvedPlaceholder = resolveComposerPlaceholder(placeholder, isMobileTouch);
  const state = useComposerState({ conversationId, threadId, compact });
  const slash = useSlashCommandController(conversationId, threadId, state);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId) ?? null);
  if (Boolean(conversation?.archivedAt)) {
    return (
      <div className="mbot-composer-wrap">
        <ArchivedConversationBar conversationId={conversationId} />
      </div>
    );
  }
  const surfaceConversation = threadId === null ? (conversation ?? undefined) : undefined;
  const isGroupChat = isTrueMultiMemberGroupChat(conversation);
  return (
    <div className="mbot-composer-wrap">
      {state.mentionPicker.pickerOpen ? (
        <MentionPicker candidates={state.mentionPicker.filteredCandidates} activeIndex={state.mentionPicker.activeIndex} onSelect={state.mentionPicker.selectCandidate} onHoverIndex={state.mentionPicker.setActiveIndex} onDismiss={state.mentionPicker.dismiss} />
      ) : null}
      {slash.paletteOpen ? (
        <SlashCommandPalette
          commands={slash.filteredCommands}
          skills={slash.filteredSkills}
          activeIndex={slash.activeIndex}
          onSelect={(cmd) => void slash.executeCommand(cmd)}
          onSelectSkill={slash.selectSkill}
          onHoverIndex={slash.setActiveIndex}
          onDismiss={slash.dismissPalette}
        />
      ) : null}
      {isGroupChat ? <GroupWakeBar conversationId={conversationId} threadId={threadId} /> : null}
      <ComposerQueuePanel conversationId={conversationId} threadId={threadId} compact={compact} />
      <PendingOutboundTray conversationId={conversationId} threadId={threadId} compact={compact} />
      <ComposerAskQuestionDock conversationId={conversationId} threadId={threadId} compact={compact} />
      <ComposerSurface conversationId={conversationId} threadId={threadId} conversation={surfaceConversation} state={state} compact={compact} placeholder={resolvedPlaceholder} enterKeyHint={resolveComposerEnterKeyHint(isMobileTouch)} slashNotice={slash.slashNotice} onDismissSlashNotice={slash.dismissSlashNotice} onKeyDown={slash.handleKeyDown} />
    </div>
  );
}
