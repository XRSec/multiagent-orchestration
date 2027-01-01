/**
 * Purpose: Cindy 8px multiline ComposerBar with docked LiveChecklistDock, @mention picker, reply quote, and Send/Stop beam.
 * Context: Reusable across main conversation timeline (threadId=null) and isolated Topic Thread drawers.
 * Exports/Usage: Export ComposerBar and ComposerBarProps from './ComposerBar.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./useComposerState.ts, ./composerModel.ts.
 */
import { useCallback, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, CornerDownRight, Terminal, X } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '../../components/ui/index.ts';
import { resolvePartnerDisplayName } from '../../utils/partnerDisplayName.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { isTrueMultiMemberGroupChat, type ConversationRecord, type MessageDispatchResult, type ReplyQuoteTarget } from '../../types/index.ts';
import { PermissionModePopover, useDismissiblePopover } from '../home/HeroToolbarPopovers.tsx';
import { PERMISSION_MODE_ICONS, PERMISSION_MODE_META, UnifiedModelSelector } from '../model-selector/index.ts';
import { useComposerRuntimeSlot, useThreadRuntime } from './useComposerRuntimeSlot.ts';
import { AttachmentStrip } from './AttachmentStrip.tsx';
import { ArchivedConversationBar } from './ArchivedConversationBar.tsx';
import { ComposerAddButton } from './ComposerAddButton.tsx';
import { ComposerAskQuestionDock } from './ComposerAskQuestionDock.tsx';
import { ComposerDiffCommentStrip } from './ComposerDiffCommentStrip.tsx';
import { ComposerLinkRefStrip } from './ComposerLinkRefStrip.tsx';
import { ComposerMessageEditBanner } from './ComposerMessageEditBanner.tsx';
import { ComposerQueueEditBanner } from './ComposerQueueEditBanner.tsx';
import { ComposerQueuePanel } from './ComposerQueuePanel.tsx';
import { ComposerRichEditor } from './ComposerRichEditor.tsx';
import { ComposerSendButton } from './ComposerSendButton.tsx';
import { GroupWakeBar } from './GroupWakeBar.tsx';
import { MentionPicker } from './MentionPicker.tsx';
import { PendingOutboundTray } from './PendingOutboundTray.tsx';
import { PermissionFeedbackBanner } from './PermissionFeedbackBanner.tsx';
import { SlashCommandPalette } from './SlashCommandPalette.tsx';
import { doesHarnessSupportSteer, resolveFooterSendControls } from './steerCapabilityGate.ts';
import {
  filterVisibleComposerDispatches, formatDispatchBadgeLabel, resolveConversationLeadHarness, resolveConversationPermissionMode,
} from './composerModel.ts';
import { isMobileTouchComposerRuntime, resolveComposerEnterKeyHint, resolveComposerPlaceholder } from './mobileEnterPolicy.ts';
import { useMobileReadingComposer } from './useMobileReadingComposer.ts';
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

const DISPATCH_TONE: Record<MessageDispatchResult['action'], BadgeTone> = { woken: 'ok', steered: 'thinking', queued: 'warn', skipped: 'neutral' };

function ReplyQuoteBanner({ target, onClear }: { target: ReplyQuoteTarget; onClear: () => void }) {
  const { t } = useTranslation('composer');
  const partners = useDaemonStore((s) => s.partners);
  const senderLabel = target.senderKind === 'user' ? t('replyQuote.userSender') : resolvePartnerDisplayName(target.senderId, partners);
  return (
    <div className="mbot-composer-reply" data-testid="reply-quote-banner">
      <div className="mbot-composer-reply__main">
        <CornerDownRight size={12} aria-hidden="true" className="mbot-composer-reply__icon" />
        <Badge tone="info" size="xs" mono>{t('replyQuote.replyingTo', { sender: senderLabel })}</Badge>
        <span className="mbot-composer-reply__text">{target.excerpt}</span>
      </div>
      <Button variant="ghost" size="xs" iconOnly aria-label={t('replyQuote.cancelAria')} onClick={onClear}>
        <X size={12} />
      </Button>
    </div>
  );
}

function ComposerRuntimeSelectorSlot({ conversation, threadId }: { conversation: ConversationRecord; threadId: string | null }) {
  const { selector, error } = useComposerRuntimeSlot(conversation, threadId);
  return (
    <>
      <UnifiedModelSelector compact placement="top" align="right" engineFilter="all" {...selector} />
      {error ? <span role="alert" className="mbot-thread-model-error">{error}</span> : null}
    </>
  );
}

function ComposerPermissionPill({ conversation }: { conversation: ConversationRecord }) {
  const { t } = useTranslation('composer');
  const partners = useDaemonStore((s) => s.partners);
  const [open, setOpen] = useState(false);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismissiblePopover(open ? 'permission' : null, slotRef, close);

  const leadMember = conversation.members.find((m) => m.role === 'lead') ?? conversation.members[0];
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
        aria-label={t('permissionPill.switchAria', { label: permMeta.label })}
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
  const { t } = useTranslation('composer');
  const partners = useDaemonStore((s) => s.partners);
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
            label: hasDraftText ? t('addMenu.slashSkillLabel') : t('addMenu.slashCommandAndSkillLabel'),
            subtitle: hasDraftText ? t('addMenu.slashSkillSubtitle') : t('addMenu.slashCommandAndSkillSubtitle'),
            icon: Terminal,
            onSelect: state.insertSlashTrigger,
          },
        ]}
      />
      {!compact && conversation ? <ComposerPermissionPill conversation={conversation} /> : null}
      {state.detectedMentions.map((partnerId) => (
        <Badge key={`mention:${partnerId}`} tone="info" size="xs" title={partnerId}>@{resolvePartnerDisplayName(partnerId, partners)}</Badge>
      ))}
      {visibleDispatches.map((dispatch) => (
        <Badge key={`dispatch:${dispatch.partnerId}`} tone={DISPATCH_TONE[dispatch.action]} size="xs" title={dispatch.partnerId}>
          {formatDispatchBadgeLabel(dispatch, partners)}
        </Badge>
      ))}
    </div>
  );
}

interface ComposerFooterProps {
  threadId: string | null;
  leadHarness: ReturnType<typeof resolveConversationLeadHarness>;
  conversation: ConversationRecord | undefined;
  compact: boolean;
  canSend: boolean;
  supportsSteer: boolean;
  state: ReturnType<typeof useComposerState>;
}

function showRuntimeSelector(conversation: ConversationRecord | undefined, threadId: string | null, compact: boolean): conversation is ConversationRecord {
  return Boolean(conversation && (threadId || !compact));
}

function buildFooterSendHandlers(
  state: ReturnType<typeof useComposerState>,
  isEditMode: boolean,
  steerAllowed: boolean,
  gateMode: ReturnType<typeof resolveFooterSendControls>['gateMode'],
) {
  return {
    onSelectDeliveryMode: isEditMode ? undefined : (m: 'steer' | 'queue') => state.setDeliveryMode(gateMode(m)),
    onSendWithMode: isEditMode ? undefined : (m: 'steer' | 'queue') => void state.handleSendWithMode(gateMode(m)),
    onInterruptAndSend: isEditMode ? undefined : () => void state.handleInterruptAndSend(),
    onSend: () => void (state.deliveryMode === 'steer' && !steerAllowed ? state.handleSendWithMode('queue') : state.handleSend()),
    onStop: () => void state.handleAbortAllRunning(),
  };
}

function ComposerFooter({ conversation, threadId, leadHarness, compact, canSend, supportsSteer, state }: ComposerFooterProps) {
  const { t } = useTranslation('composer');
  const isRunning = state.runningTurns.length > 0;
  const isQueueEdit = Boolean(state.queueEditTarget);
  const isMessageEdit = Boolean(state.messageEditTarget);
  const { effectiveMode, steerAllowed, sendLabel, gateMode } = resolveFooterSendControls({
    draftText: state.draft, runningTurns: state.runningTurns, supportsSteer, requestedMode: state.deliveryMode,
    canSend, isQueueEdit, isMessageEdit, messageEditSubmitting: Boolean(state.messageEditTarget?.submitting),
  });
  const handlers = buildFooterSendHandlers(state, isQueueEdit || isMessageEdit, steerAllowed, gateMode);

  return (
    <div className="mbot-composer-footer" data-running={isRunning ? 'true' : undefined}>
      <ComposerMetaRow conversation={conversation} compact={compact || Boolean(threadId)} state={state} />
      <div className="mbot-composer-actions">
        {showRuntimeSelector(conversation, threadId, compact) ? (
          <ComposerRuntimeSelectorSlot key={threadId ?? 'main'} conversation={conversation} threadId={threadId} />
        ) : null}
        <ComposerSendButton
          canSend={canSend} sending={state.sending} isRunning={isRunning} aborting={state.abortingIds.length > 0}
          sendLabel={sendLabel} stopLabel={t('sendButton.stopRunningPartners')} engine={leadHarness} deliveryMode={effectiveMode}
          {...handlers}
        />
      </div>
    </div>
  );
}

type ConvTitleEntry = Pick<ConversationRecord, 'id' | 'title'>;

function areConvTitlesEqual(cached: readonly ConvTitleEntry[], next: readonly ConversationRecord[]): boolean {
  if (cached.length !== next.length) return false;
  let orderedMatch = true;
  for (let i = 0; i < cached.length; i += 1) {
    if (cached[i].id !== next[i].id || cached[i].title !== next[i].title) { orderedMatch = false; break; }
  }
  if (orderedMatch) return true;
  const byId = new Map(cached.map((item) => [item.id, item.title]));
  if (byId.size !== next.length) return false;
  for (const item of next) {
    if (byId.get(item.id) !== item.title) return false;
  }
  return true;
}

function useConversationTitleEntries(): readonly ConvTitleEntry[] {
  const cacheRef = useRef<readonly ConvTitleEntry[]>([]);
  return useDaemonStore((s) => {
    if (areConvTitlesEqual(cacheRef.current, s.conversations)) return cacheRef.current;
    cacheRef.current = s.conversations.map((c) => ({ id: c.id, title: c.title }));
    return cacheRef.current;
  });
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
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  const { t } = useTranslation('composer');
  const conversations = useConversationTitleEntries();
  return (
    <ComposerRichEditor
      ref={state.textareaRef}
      className="mbot-composer-rich-editor mbot-composer-textarea"
      value={state.draft}
      placeholder={placeholder}
      compact={compact}
      enterKeyHint={enterKeyHint}
      ariaLabel={t('input.ariaLabel')}
      skills={state.availableSkills}
      mentionCandidates={state.mentionCandidates}
      conversations={conversations}
      onChange={state.updateDraft}
      onCursorChange={state.setCursorPos}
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
  slashOpen: boolean;
  slashNotice: string | null;
  onDismissSlashNotice: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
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
  const { t } = useTranslation('composer');
  return (
    <>
      {slashNotice ? (
        <div className="mbot-composer-error" role="status" style={{ color: 'var(--status-ok)', backgroundColor: 'var(--status-ok-soft)' }}>
          <span>{slashNotice}</span>
          <Button variant="ghost" size="xs" iconOnly aria-label={t('notice.dismissNoticeAria')} onClick={onDismissSlashNotice}><X size={12} /></Button>
        </div>
      ) : null}
      {sendError ? (
        <div className="mbot-composer-error" role="alert">
          <span>{sendError}</span>
          <Button variant="ghost" size="xs" iconOnly aria-label={t('notice.dismissErrorAria')} onClick={onDismissSendError}><X size={12} /></Button>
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

function AskComposerStatusBanner({ state }: { state: ReturnType<typeof useComposerState> }) {
  const { t } = useTranslation('composer');
  if (!state.activePendingAskTicket || state.queueEditTarget || state.messageEditTarget) return null;
  if (state.isAskDraftHeld) {
    return (
      <div className="mbot-message-edit-banner" role="status" data-testid="ask-typing-guard-banner">
        <div className="mbot-message-edit-banner__row">
          <span className="mbot-message-edit-banner__label">{t('askDock.typingGuardHeldNotice', { partner: state.activePendingAskPartnerName })}</span>
          <Button size="xs" variant="ghost" data-testid="ask-release-hold-btn" onClick={state.releaseAskDraftHold}>{t('askDock.releaseHoldBtn')}</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="mbot-message-edit-banner" role="status" data-testid="ask-capture-banner">
      <div className="mbot-message-edit-banner__row">
        <span className="mbot-message-edit-banner__label">{t('askDock.composerCaptureBanner', { partner: state.activePendingAskPartnerName })}</span>
      </div>
    </div>
  );
}

function ComposerSurface(p: ComposerSurfaceProps) {
  const { state, compact } = p;
  const { collapsed, boxProps } = useMobileReadingComposer(p);
  const partners = useDaemonStore((s) => s.partners);
  const threadHarness = useThreadRuntime(p.conversationId, p.threadId)?.harness;
  const leadHarness = threadHarness ?? resolveConversationLeadHarness(p.conversation, partners);
  const supportsSteer = doesHarnessSupportSteer(leadHarness);
  const hasText = state.draft.trim().length > 0;
  const canSend = resolveComposerCanSend(state, hasText);
  const boxClass = compact ? 'mbot-composer-box mbot-composer-box--compact' : 'mbot-composer-box';
  return (
    <div {...boxProps} className={collapsed ? `${boxClass} mbot-composer-box--mobile-collapsed` : boxClass}
      data-mobile-collapsed={collapsed ? 'true' : undefined} onDragOver={state.imageAttachments.handleDragOver} onDrop={state.imageAttachments.handleDrop}>
      <ComposerEditBannerSlot state={state} hasText={hasText} />
      <AskComposerStatusBanner state={state} />
      <PermissionFeedbackBanner
        ticket={state.activePendingStandardPermission}
        partnerName={state.activePendingStandardPermissionPartnerName}
        declineOnSend={state.declinePermissionOnSend}
        onToggleDeclineOnSend={state.setDeclinePermissionOnSend}
      />
      {state.replyTarget ? <ReplyQuoteBanner target={state.replyTarget} onClear={state.clearReplyTarget} /> : null}
      {p.threadId === null ? <ComposerDiffCommentStrip conversationId={p.conversationId} /> : null}
      <AttachmentStrip
        attachments={state.imageAttachments.attachments}
        error={state.imageAttachments.error}
        onRemove={state.imageAttachments.removeAttachment}
        onDismissError={state.imageAttachments.clearError}
      />
      <ComposerLinkRefStrip />
      <div className="mbot-composer-editor-slot">
        <div className="mbot-composer-editor-slot__inner">
          <ComposerInputField state={state} compact={compact} placeholder={p.placeholder} enterKeyHint={p.enterKeyHint} onKeyDown={p.onKeyDown} />
        </div>
      </div>
      <ComposerNoticeBanner slashNotice={p.slashNotice} sendError={state.sendError} onDismissSlashNotice={p.onDismissSlashNotice} onDismissSendError={state.dismissError} />
      <ComposerFooter conversation={p.conversation} threadId={p.threadId} leadHarness={leadHarness} compact={compact} canSend={canSend} supportsSteer={supportsSteer} state={state} />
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
  const state = useComposerState({ conversationId, threadId, compact });
  const { t } = useTranslation('composer');
  const resolvedPlaceholder = !placeholder && state.askCaptureActive
    ? t('askDock.composerCapturePlaceholder', { partner: state.activePendingAskPartnerName })
    : resolveComposerPlaceholder(placeholder, isMobileTouch);
  const slash = useSlashCommandController(conversationId, threadId, state);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId) ?? null);
  if (Boolean(conversation?.archivedAt)) {
    return (
      <div className="mbot-composer-wrap">
        <ArchivedConversationBar conversationId={conversationId} />
      </div>
    );
  }
  const isGroupChat = isTrueMultiMemberGroupChat(conversation);
  return (
    <div className="mbot-composer-wrap">
      {state.mentionPicker.pickerOpen ? (
        <MentionPicker candidates={state.mentionPicker.filteredCandidates} activeIndex={state.mentionPicker.activeIndex} onSelect={state.mentionPicker.selectCandidate} onHoverIndex={state.mentionPicker.setActiveIndex} onDismiss={state.mentionPicker.dismiss} />
      ) : null}
      {slash.paletteOpen ? (
        <SlashCommandPalette commands={slash.filteredCommands} skills={slash.filteredSkills} activeIndex={slash.activeIndex} onSelect={(cmd) => void slash.executeCommand(cmd)} onSelectSkill={slash.selectSkill} onHoverIndex={slash.setActiveIndex} onDismiss={slash.dismissPalette} />
      ) : null}
      {isGroupChat ? <GroupWakeBar conversationId={conversationId} threadId={threadId} /> : null}
      <ComposerQueuePanel conversationId={conversationId} threadId={threadId} compact={compact} />
      <PendingOutboundTray conversationId={conversationId} threadId={threadId} compact={compact} />
      <ComposerAskQuestionDock conversationId={conversationId} threadId={threadId} compact={compact} />
      <ComposerSurface slashOpen={slash.paletteOpen} conversationId={conversationId} threadId={threadId} conversation={conversation ?? undefined} state={state} compact={compact} placeholder={resolvedPlaceholder} enterKeyHint={resolveComposerEnterKeyHint(isMobileTouch)} slashNotice={slash.slashNotice} onDismissSlashNotice={slash.dismissSlashNotice} onKeyDown={slash.handleKeyDown} />
    </div>
  );
}
