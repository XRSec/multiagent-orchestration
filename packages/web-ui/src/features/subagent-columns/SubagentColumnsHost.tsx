/**
 * Purpose: Horizontal cascading host rendering Column 3 and Column 4+ subagent panes with smooth auto-scroll and Escape handling.
 * Context: Mounted inside ChatWorkspace next to the center chat pane (Col 2) and Topic ThreadDrawer.
 * Exports/Usage: Export SubagentColumnsHost and SubagentColumnsHostProps from './SubagentColumnsHost.tsx'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ./SubagentColumnPane.tsx, ./subagentColumns.css.
 */
import { useEffect } from 'react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { isSubagentRouteVisible } from '../../store/subagentRouteModel.ts';
import { useSubagentRouteStore } from '../../store/subagentRouteStore.ts';
import { useSplitPaneFocus } from '../split-pane/splitPaneFocusContext.ts';
import { SubagentColumnPane } from './SubagentColumnPane.tsx';
import './subagentColumns.css';

export interface SubagentColumnsHostProps {
  conversationId: string;
}

function isBlockingFocus(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

export function SubagentColumnsHost({ conversationId }: SubagentColumnsHostProps) {
  const isPaneFocused = useSplitPaneFocus();
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  const subagentPaneWidth = useDaemonStore((s) => s.subagentPaneWidth);
  const isVisible = isSubagentRouteVisible(openSubagentPanes, routeState, conversationId);
  const panes = isVisible ? openSubagentPanes.filter((p) => p.conversationId === conversationId) : [];
  const activePane = panes.length > 0 ? panes[panes.length - 1] : null;
  const tailDepth = activePane ? activePane.depth : null;

  useEffect(() => {
    if (tailDepth === null || !isPaneFocused) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (isBlockingFocus(event.target)) return;
      if (
        document.querySelector(
          '.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-cmdk-scrim, .mbot-file-viewer-scrim, .mbot-crumb-switcher__popover',
        )
      ) {
        return;
      }
      event.preventDefault();
      daemonStore.closeSubagentPaneFromDepth(tailDepth);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tailDepth, isPaneFocused]);

  if (!activePane) return null;

  return (
    <div className="mbot-subagent-route-host" data-testid="subagent-columns-host">
      <SubagentColumnPane
        key={activePane.paneId}
        entry={activePane}
        allPanes={panes}
        paneWidth={subagentPaneWidth}
        routeMode
      />
    </div>
  );
}
