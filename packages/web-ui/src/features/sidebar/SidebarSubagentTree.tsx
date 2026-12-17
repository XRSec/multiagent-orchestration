/**
 * Purpose: T3 Code-style Level 3 & Level 4+ subagent tree rows rendered beneath a Level 2 ConversationRow in SidebarPane.
 * Context: Displays 1px vertical guide lines, live running pulse / completed / failed indicators, and one-click cascading pane opening.
 * Exports/Usage: Export SidebarSubagentTree and SidebarSubagentTreeProps from './SidebarSubagentTree.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./sidebarSubagentTree.ts, ../../types/index.ts.
 */
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { SubagentPaneEntry } from '../../types/index.ts';
import { isSubagentNodeActive, type SidebarSubagentNode } from './sidebarSubagentTree.ts';

export interface SidebarSubagentTreeProps {
  nodes: readonly SidebarSubagentNode[];
  onSelectConversation: (conversationId: string) => void;
  ancestors?: readonly SubagentPaneEntry[];
  nested?: boolean;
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

function openNodeLineage(
  node: SidebarSubagentNode,
  ancestors: readonly SubagentPaneEntry[],
  onSelectConversation: (conversationId: string) => void,
): void {
  const lineage = [...ancestors, node.paneEntry];
  onSelectConversation(node.conversationId);
  for (const pane of lineage) {
    daemonStore.openSubagentPane(pane);
  }
}

function formatHarnessTag(harness?: SidebarSubagentNode['harness']): string | null {
  if (harness === 'claude-code') return 'CC';
  if (harness === 'agy') return 'AGY';
  return null;
}

function SubagentTreeNodeItem({
  node,
  ancestors,
  openPanes,
  onSelectConversation,
}: {
  node: SidebarSubagentNode;
  ancestors: readonly SubagentPaneEntry[];
  openPanes: readonly SubagentPaneEntry[];
  onSelectConversation: (conversationId: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const active = isSubagentNodeActive(node, openPanes);
  const metaHint = formatNodeMetaHint(node);
  const harnessTag = node.brokerManaged ? formatHarnessTag(node.harness) : null;
  const showSubtitle = Boolean(node.title && node.title !== node.roleLabel);
  const brokerHint = node.brokerManaged ? t('subagent.brokerManagedTag') : '';
  const fullTooltip = `${showSubtitle ? `${node.roleLabel} · ${node.title}` : node.roleLabel}${brokerHint}`;
  const testId = node.managedRunId ? `sidebar-managed-node-${node.managedRunId}` : `sidebar-subagent-node-L${node.depth}`;

  return (
    <li className="mbot-subagent-tree__item" data-depth={node.depth}>
      <button
        type="button"
        className={`mbot-subagent-tree__row${active ? ' mbot-subagent-tree__row--active' : ''}`}
        aria-current={active ? 'true' : undefined}
        title={fullTooltip}
        data-testid={testId}
        onClick={() => openNodeLineage(node, ancestors, onSelectConversation)}
      >
        <SubagentNodeStatusIcon status={node.status} />
        <span className="mbot-subagent-tree__labels">
          <span className="mbot-subagent-tree__role">{node.roleLabel}</span>
          {harnessTag ? <span className="mbot-subagent-tree__broker-pill" title={t('subagent.brokerManagedTooltip')}>{harnessTag}</span> : null}
          {showSubtitle ? <span className="mbot-subagent-tree__title">{node.title}</span> : null}
        </span>
        {metaHint ? <span className="mbot-subagent-tree__meta">{metaHint}</span> : null}
      </button>
      {node.children.length > 0 ? (
        <SidebarSubagentTreeList
          nodes={node.children}
          ancestors={[...ancestors, node.paneEntry]}
          openPanes={openPanes}
          onSelectConversation={onSelectConversation}
          nested
        />
      ) : null}
    </li>
  );
}

function SidebarSubagentTreeList({
  nodes,
  ancestors,
  openPanes,
  onSelectConversation,
  nested = false,
}: {
  nodes: readonly SidebarSubagentNode[];
  ancestors: readonly SubagentPaneEntry[];
  openPanes: readonly SubagentPaneEntry[];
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
}: SidebarSubagentTreeProps) {
  const openPanes = useDaemonStore((state) => state.openSubagentPanes);
  return (
    <SidebarSubagentTreeList
      nodes={nodes}
      ancestors={ancestors}
      openPanes={openPanes}
      onSelectConversation={onSelectConversation}
      nested={nested}
    />
  );
}
