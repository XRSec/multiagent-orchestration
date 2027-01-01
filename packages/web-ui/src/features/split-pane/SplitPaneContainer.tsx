/**
 * Purpose: Slot container wrapping a Left or Right split pane with SplitPaneFocusContext, focus capture, header, and pane body.
 * Context: Reuses ChatTimelinePane + ComposerBar for conversations and SubagentColumnPane(routeMode) for right subagent splits.
 * Exports/Usage: Export SplitPaneContainer and SplitPaneContainerProps from './SplitPaneContainer.tsx'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../store/splitPaneStore.ts, ../chat/index.ts, ../subagent-columns/index.ts.
 */
import { memo, useEffect, useMemo, type CSSProperties, type FocusEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { SplitPaneTarget, SplitSlot } from '../../store/splitPaneModel.ts';
import { splitPaneStore } from '../../store/splitPaneStore.ts';
import { isSubagentRouteVisible } from '../../store/subagentRouteModel.ts';
import { useSubagentRouteStore } from '../../store/subagentRouteStore.ts';
import type { SubagentPaneEntry } from '../../types/index.ts';
import { ChatTimelinePane, LiveRunningTasksBottomOrb, LiveRunningTasksHeaderTrigger } from '../chat/index.ts';
import { ComposerBar } from '../composer/index.ts';
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import { SubagentColumnPane, SubagentColumnsHost } from '../subagent-columns/index.ts';
import { ConversationInlineCards } from '../threads-cards/index.ts';
import { SplitPaneHeader } from './SplitPaneHeader.tsx';
import { SplitPaneFocusContext, type SplitPaneFocusValue } from './splitPaneFocusContext.ts';
import './splitPane.css';

export interface SplitPaneContainerProps {
  readonly slot: SplitSlot;
  readonly leftConversationId: string;
  readonly rightPane: SplitPaneTarget;
  readonly isFocused: boolean;
  readonly style?: CSSProperties;
  readonly onFocusSlot?: (slot: SplitSlot) => void;
  readonly onSwap?: () => void;
  readonly onPromoteFullPage?: () => void;
  readonly onCloseSlot?: (slot: SplitSlot) => void;
}

function isNoFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('[data-split-pane-no-focus]'));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

function resolveSlotConversationId(slot: SplitSlot, leftConversationId: string, rightPane: SplitPaneTarget): string {
  if (slot === 'left') return leftConversationId;
  return rightPane.kind === 'conversation' ? rightPane.conversationId : rightPane.parentConversationId;
}

function resolveSubagentTitle(entry: SubagentPaneEntry | undefined, fallbackTitle: string, companionTitle: string): string {
  if (!entry) return fallbackTitle;
  if (entry.kind === 'companion') return companionTitle;
  return entry.roleLabel || fallbackTitle;
}

function useRightSubagentEscapeClose(enabled: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || isEditableTarget(event.target)) return;
      if (document.querySelector('.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-cmdk-scrim, .mbot-file-viewer-scrim')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, onClose]);
}

function renderSplitExtraCards(cid: string) {
  return <ConversationInlineCards conversationId={cid} threadId={null} showPermissions={false} />;
}

function SplitConversationPaneBody({
  conversationId,
  isFocused,
}: {
  readonly conversationId: string;
  readonly isFocused: boolean;
}) {
  const { isMobile } = useMobileNav();
  const activeThreadId = useDaemonStore((s) => (!isMobile && isFocused ? s.activeThreadId : null));
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  const hasOpenSubagentPanes = isSubagentRouteVisible(openSubagentPanes, routeState, conversationId);

  return (
    <div className="mbot-split-pane__body">
      {!isMobile && isFocused ? (
        <div className="mbot-live-tasks-header-dock" data-has-conv="true" data-hub-maximized="false">
          <LiveRunningTasksHeaderTrigger conversationId={conversationId} activeThreadId={activeThreadId} />
        </div>
      ) : null}
      <ChatTimelinePane
        conversationId={conversationId}
        overrideBody={hasOpenSubagentPanes ? <SubagentColumnsHost conversationId={conversationId} /> : undefined}
        renderExtraCards={renderSplitExtraCards}
      />
      {!hasOpenSubagentPanes ? (
        <div className="mbot-shell__composer">
          <div className="mbot-shell__composer-inner">
            <LiveRunningTasksBottomOrb conversationId={conversationId} threadId={null} />
            <ComposerBar conversationId={conversationId} threadId={null} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SplitSubagentPaneBody({ lineage }: { readonly lineage: readonly SubagentPaneEntry[] }) {
  const activeEntry = lineage[lineage.length - 1];
  if (!activeEntry) return null;
  return (
    <div className="mbot-split-pane__body">
      <SubagentColumnPane
        key={activeEntry.paneId}
        entry={activeEntry}
        allPanes={lineage}
        paneWidth={0}
        routeMode
      />
    </div>
  );
}

function useSplitPaneContainerMeta(
  slot: SplitSlot,
  leftConversationId: string,
  rightPane: SplitPaneTarget,
  isFocused: boolean,
) {
  const { t } = useTranslation('workspace');
  const conversationId = resolveSlotConversationId(slot, leftConversationId, rightPane);
  const isRightSubagent = slot === 'right' && rightPane.kind === 'subagent';
  const activeSubagent = isRightSubagent ? rightPane.lineage[rightPane.lineage.length - 1] : undefined;
  const convTitle = useDaemonStore((s) => {
    if (isRightSubagent) return '';
    return s.conversations.find((c) => c.id === conversationId)?.title?.trim() || conversationId;
  });
  const paneTitle = isRightSubagent
    ? resolveSubagentTitle(activeSubagent, t('splitPane.subagentFallbackTitle'), t('subagent.companionTitle'))
    : convTitle;
  const focusCtx = useMemo<SplitPaneFocusValue>(
    () => ({ isFocused, slot, isSplit: true, conversationId }),
    [isFocused, slot, conversationId],
  );
  return { conversationId, isRightSubagent, paneTitle, focusCtx };
}

export const SplitPaneContainer = memo(function SplitPaneContainer(props: SplitPaneContainerProps) {
  const { slot, leftConversationId, rightPane, isFocused, style, onFocusSlot, onSwap, onPromoteFullPage, onCloseSlot } = props;
  const { conversationId, isRightSubagent, paneTitle, focusCtx } = useSplitPaneContainerMeta(
    slot, leftConversationId, rightPane, isFocused,
  );
  const handleClose = (): void => {
    if (onCloseSlot) onCloseSlot(slot);
    else void splitPaneStore.closeSlot(slot);
  };
  useRightSubagentEscapeClose(isRightSubagent && isFocused, handleClose);
  const triggerFocus = (target: EventTarget | null): void => {
    if (isFocused || isNoFocusTarget(target)) return;
    if (onFocusSlot) onFocusSlot(slot);
    else void splitPaneStore.focusSlot(slot);
  };

  return (
    <SplitPaneFocusContext.Provider value={focusCtx}>
      <div
        className={`mbot-split-pane${isRightSubagent ? ' mbot-split-pane--subagent' : ''}`}
        style={style}
        data-split-pane={slot}
        data-split-focused={String(isFocused)}
        data-testid={`split-pane-${slot}`}
        onPointerDownCapture={(e: PointerEvent<HTMLDivElement>) => triggerFocus(e.target)}
        onFocusCapture={(e: FocusEvent<HTMLDivElement>) => triggerFocus(e.target)}
      >
        <SplitPaneHeader slot={slot} isFocused={isFocused} title={paneTitle} rightPaneKind={rightPane.kind}
          conversationId={conversationId} onSwap={onSwap} onPromoteFullPage={onPromoteFullPage} onClose={handleClose} />
        {slot === 'right' && rightPane.kind === 'subagent' ? (
          <SplitSubagentPaneBody lineage={rightPane.lineage} />
        ) : (
          <SplitConversationPaneBody conversationId={conversationId} isFocused={isFocused} />
        )}
      </div>
    </SplitPaneFocusContext.Provider>
  );
});
