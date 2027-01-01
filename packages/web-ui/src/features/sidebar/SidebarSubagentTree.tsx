/**
 * Purpose: T3 Code-style Level 3 & Level 4+ subagent tree rows rendered beneath a Level 2 ConversationRow in SidebarPane.
 * Context: Displays 1px vertical guide lines, live running pulse / completed / failed indicators, and one-click cascading pane opening.
 * Exports/Usage: Export SidebarSubagentTree and SidebarSubagentTreeProps from './SidebarSubagentTree.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./sidebarSubagentTree.ts, ../../types/index.ts.
 */
import { useTranslation } from 'react-i18next';
import { Check, Maximize2 } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  SPLIT_PANE_MIN_VIEWPORT_WIDTH,
  isSubagentOpenInRightSplit,
  type SplitPaneState,
} from '../../store/splitPaneModel.ts';
import { splitPaneStore, useSplitPaneState, useSplitViewportEligible } from '../../store/splitPaneStore.ts';
import type { SubagentPaneEntry } from '../../types/index.ts';
import { useSubagentRowSplitDrag } from './sidebarSplitDrag.ts';
import { openSidebarSubagent, SplitSlotBadge } from './sidebarSplitHelpers.ts';
import { isSubagentNodeActive, type SidebarSubagentNode } from './sidebarSubagentTree.ts';
import './sidebarSplit.css';

export interface SidebarSubagentTreeProps {
  nodes: readonly SidebarSubagentNode[];
  onSelectConversation: (conversationId: string) => void;
  ancestors?: readonly SubagentPaneEntry[];
  nested?: boolean;
  splitState?: SplitPaneState;
  splitViewportEligible?: boolean;
}

function SubagentNodeStatusIcon({ status }: { status: SidebarSubagentNode['status'] }) {
  const { t } = useTranslation('sidebar');
  if (status === 'completed') {
    return (
      <span className="mbot-subagent-tree__status mbot-subagent-tree__status--completed" aria-label={t('subagent.statusCompleted')}>
        <Check size={10} strokeWidth={2.4} aria-hidden="true" />
      </span>
    );
  }
  if (status === 'failed') {
    return <span className="mbot-subagent-tree__status mbot-subagent-tree__status--failed" aria-label={t('subagent.statusFailed')} />;
  }
  return (
    <span
      className="mbot-subagent-tree__status mbot-subagent-tree__status--running mbot-thinking-pulse"
      aria-label={t('subagent.statusRunning')}
    />
  );
}

function formatNodeMetaHint(node: SidebarSubagentNode): string | null {
  if (node.toolCount > 0) return i18n.t('sidebar:subagent.stepCount', { count: node.toolCount });
  if (!node.modelLabel) return null;
  const compact = node.modelLabel
    .replace(/\[1m\]$/i, '')
    .replace(/^(?:auto|agy|anthropic|google)\//i, '')
    .replace(/^(?:claude-|gemini-\d+(?:\.\d+)?-)/i, '')
    .replace(/-\d{8}$/, '')
    .trim();
  if (!compact) return null;
  return compact.length <= 10 ? compact : `${compact.slice(0, 9)}…`;
}

function formatHarnessTag(harness?: SidebarSubagentNode['harness']): string | null {
  if (harness === 'claude-code') return 'CC';
  if (harness === 'agy') return 'AGY';
  return null;
}

interface SubagentTreeRowContentProps {
  node: SidebarSubagentNode;
  lineage: readonly SubagentPaneEntry[];
  active: boolean;
  inRightSplit: boolean;
  splitFocused: boolean;
  viewportEligible: boolean;
  fullTooltip: string;
  testId: string;
}

function SubagentTreeRowContent({
  node, lineage, active, inRightSplit, splitFocused, viewportEligible, fullTooltip, testId,
}: SubagentTreeRowContentProps) {
  const { t } = useTranslation('sidebar');
  const { rowWrapClass, onPointerDown } = useSubagentRowSplitDrag(node, lineage, viewportEligible);
  const metaHint = formatNodeMetaHint(node);
  const harnessTag = node.brokerManaged ? formatHarnessTag(node.harness) : null;
  const showSubtitle = Boolean(node.title && node.title !== node.roleLabel);
  return (
    <div className={rowWrapClass} onPointerDown={onPointerDown}>
      <button
        type="button"
        className={`mbot-subagent-tree__row${active ? ' mbot-subagent-tree__row--active' : ''}`}
        aria-current={active ? 'true' : undefined}
        title={fullTooltip}
        data-testid={testId}
        onClick={(e) => openSidebarSubagent(node.conversationId, lineage, e, { viewportEligible })}
        onAuxClick={(e) => {
          if (e.button === 1) openSidebarSubagent(node.conversationId, lineage, e, { viewportEligible });
        }}
      >
        <SubagentNodeStatusIcon status={node.status} />
        <span className="mbot-subagent-tree__labels">
          <span className="mbot-subagent-tree__role">{node.roleLabel}</span>
          {harnessTag ? <span className="mbot-subagent-tree__broker-pill" title={t('subagent.brokerManagedTooltip')}>{harnessTag}</span> : null}
          {showSubtitle ? <span className="mbot-subagent-tree__title">{node.title}</span> : null}
        </span>
        {inRightSplit ? <SplitSlotBadge slot="right" focused={splitFocused} className="mbot-subagent-tree__split-badge" /> : null}
        {metaHint ? <span className="mbot-subagent-tree__meta">{metaHint}</span> : null}
      </button>
      <button
        type="button"
        className="mbot-subagent-tree__fullpage-btn"
        data-testid={`${testId}-fullpage-btn`}
        aria-label={t('subagent.openFullPageAria')}
        title={t('subagent.openFullPageTitle')}
        onClick={(e) => {
          e.stopPropagation();
          openSidebarSubagent(node.conversationId, lineage, { metaKey: true, preventDefault: () => e.preventDefault() }, { viewportEligible });
        }}
      >
        <Maximize2 size={11} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}

function SubagentTreeNodeItem({
  node, ancestors, openPanes, splitState, viewportEligible, onSelectConversation,
}: {
  node: SidebarSubagentNode;
  ancestors: readonly SubagentPaneEntry[];
  openPanes: readonly SubagentPaneEntry[];
  splitState: SplitPaneState;
  viewportEligible: boolean;
  onSelectConversation: (conversationId: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const lineage = [...ancestors, node.paneEntry];
  const splitMatchId = node.managedRunId ?? node.paneEntry.paneId ?? node.paneEntry.rootToolCallId;
  const inRightSplit = isSubagentOpenInRightSplit(splitState, node.conversationId, splitMatchId);
  const active = isSubagentNodeActive(node, openPanes) || inRightSplit;
  const showSubtitle = Boolean(node.title && node.title !== node.roleLabel);
  const fullTooltip = `${showSubtitle ? `${node.roleLabel} · ${node.title}` : node.roleLabel}${node.brokerManaged ? t('subagent.brokerManagedTag') : ''}`;
  const testId = node.managedRunId ? `sidebar-managed-node-${node.managedRunId}` : `sidebar-subagent-node-L${node.depth}`;

  return (
    <li className="mbot-subagent-tree__item" data-depth={node.depth}>
      <SubagentTreeRowContent
        node={node} lineage={lineage} active={active} inRightSplit={inRightSplit}
        splitFocused={splitState.focusedSlot === 'right'} viewportEligible={viewportEligible}
        fullTooltip={fullTooltip} testId={testId}
      />
      {node.children.length > 0 ? (
        <SidebarSubagentTreeList
          nodes={node.children} ancestors={lineage} openPanes={openPanes}
          splitState={splitState} viewportEligible={viewportEligible} onSelectConversation={onSelectConversation} nested
        />
      ) : null}
    </li>
  );
}

function SidebarSubagentTreeList({
  nodes,
  ancestors,
  openPanes,
  splitState,
  viewportEligible,
  onSelectConversation,
  nested = false,
}: {
  nodes: readonly SidebarSubagentNode[];
  ancestors: readonly SubagentPaneEntry[];
  openPanes: readonly SubagentPaneEntry[];
  splitState: SplitPaneState;
  viewportEligible: boolean;
  onSelectConversation: (conversationId: string) => void;
  nested?: boolean;
}) {
  const { t } = useTranslation('sidebar');
  if (nodes.length === 0) return null;
  return (
    <ul
      className={`mbot-subagent-tree${nested ? ' mbot-subagent-tree--nested' : ''}`}
      role="list"
      aria-label={t(nested ? 'subagent.nestedListAria' : 'subagent.listAria')}
    >
      {nodes.map((node) => (
        <SubagentTreeNodeItem
          key={node.id}
          node={node}
          ancestors={ancestors}
          openPanes={openPanes}
          splitState={splitState}
          viewportEligible={viewportEligible}
          onSelectConversation={onSelectConversation}
        />
      ))}
    </ul>
  );
}

export function SidebarSubagentTree({
  nodes,
  onSelectConversation,
  ancestors = [],
  nested = false,
  splitState,
  splitViewportEligible,
}: SidebarSubagentTreeProps) {
  const openPanes = useDaemonStore((state) => state.openSubagentPanes);
  const storeSplitState = useSplitPaneState(splitPaneStore, { disabled: splitState !== undefined });
  const storeViewportEligible = useSplitViewportEligible(SPLIT_PANE_MIN_VIEWPORT_WIDTH, {
    disabled: splitViewportEligible !== undefined,
  });
  return (
    <SidebarSubagentTreeList
      nodes={nodes}
      ancestors={ancestors}
      openPanes={openPanes}
      splitState={splitState ?? storeSplitState}
      viewportEligible={splitViewportEligible ?? storeViewportEligible}
      onSelectConversation={onSelectConversation}
      nested={nested}
    />
  );
}
