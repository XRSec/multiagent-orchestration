/**
 * Purpose: Reusable React hooks and payload builders for dragging sidebar conversations and subagent tree rows into split panes.
 * Context: Keeps ConversationRow.tsx and SidebarSubagentTree.tsx compact while delegating pointer hysteresis to splitDragStore.
 * Exports/Usage: Export buildConversationSplitDragPayload, buildSubagentSplitDragPayload, useConversationRowSplitDrag, useSubagentRowSplitDrag.
 * Prerequisites: React 19, ../../types/index.ts, ../split-pane/splitDragStore.ts, ./sidebarSubagentTree.ts.
 */
import { useCallback, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import type { ConversationRecord, SubagentPaneEntry } from '../../types/index.ts';
import {
  beginSplitPointerDrag,
  getSplitDragSourceKey,
  useIsSplitDragSource,
  type SplitDragPayload,
} from '../split-pane/splitDragStore.ts';
import type { SidebarSubagentNode } from './sidebarSubagentTree.ts';

export function buildConversationSplitDragPayload(
  conversation: Pick<ConversationRecord, 'id' | 'title'>,
): SplitDragPayload {
  return {
    kind: 'conversation',
    conversationId: conversation.id,
    title: conversation.title?.trim() || conversation.id,
  };
}

export function buildSubagentSplitDragPayload(
  node: Pick<SidebarSubagentNode, 'conversationId' | 'roleLabel' | 'title'>,
  lineage: readonly SubagentPaneEntry[],
): SplitDragPayload {
  const showSubtitle = Boolean(node.title && node.title !== node.roleLabel);
  const title = showSubtitle ? `${node.roleLabel} · ${node.title}` : node.roleLabel;
  return {
    kind: 'subagent',
    parentConversationId: node.conversationId,
    lineage,
    title,
  };
}

export function useConversationRowSplitDrag(
  conversation: Pick<ConversationRecord, 'id' | 'title'>,
  viewportEligible: boolean,
  multiSelectActive: boolean,
) {
  const canDrag = viewportEligible && !multiSelectActive;
  const payload = buildConversationSplitDragPayload(conversation);
  const sourceKey = canDrag ? getSplitDragSourceKey(payload) : null;
  const isDragging = useIsSplitDragSource(sourceKey);
  const latestRef = useRef({ payload, viewportEligible, multiSelectActive });
  latestRef.current = { payload, viewportEligible, multiSelectActive };

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    const cur = latestRef.current;
    beginSplitPointerDrag(event, cur.payload, {
      viewportEligible: cur.viewportEligible,
      multiSelectActive: cur.multiSelectActive,
    });
  }, []);

  return { isDragging, onPointerDown };
}

export function useSubagentRowSplitDrag(
  node: Pick<SidebarSubagentNode, 'conversationId' | 'roleLabel' | 'title'>,
  lineage: readonly SubagentPaneEntry[],
  viewportEligible: boolean,
) {
  const payload = buildSubagentSplitDragPayload(node, lineage);
  const sourceKey = viewportEligible ? getSplitDragSourceKey(payload) : null;
  const isDragging = useIsSplitDragSource(sourceKey);
  const latestRef = useRef({ payload, viewportEligible });
  latestRef.current = { payload, viewportEligible };

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    const cur = latestRef.current;
    beginSplitPointerDrag(event, cur.payload, { viewportEligible: cur.viewportEligible });
  }, []);

  const rowWrapClass = isDragging
    ? 'mbot-subagent-tree__row-wrap mbot-subagent-tree__row-wrap--dragging'
    : 'mbot-subagent-tree__row-wrap';
  return { isDragging, rowWrapClass, onPointerDown };
}
