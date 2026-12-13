/**
 * Purpose: Pure dispatch-receipt visibility filter suppressing skipped badges and duplicate woken badges while running.
 * Context: Keeps composerModel.ts <= 500 lines and ensures ComposerBar omits noisy @partner · 已跳过 receipts.
 * Exports/Usage: Export filterVisibleComposerDispatches from './composerDispatchFilter.ts', './composerModel.ts', and './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../../types/index.ts.
 */
import type { ActivePartnerTurn, MessageDispatchResult } from '../../types/index.ts';

/** Removes skipped dispatches and deduplicates woken receipts against actively running turns. */
export function filterVisibleComposerDispatches(
  dispatches: readonly MessageDispatchResult[],
  runningTurns: readonly Pick<ActivePartnerTurn, 'partnerId' | 'status'>[] = [],
): MessageDispatchResult[] {
  if (dispatches.length === 0) return [];
  const activePartnerIds = new Set<string>();
  for (const turn of runningTurns) {
    const status: string = turn.status;
    if (status === 'running' || status === 'pending') {
      activePartnerIds.add(turn.partnerId);
    }
  }
  return dispatches.filter((dispatch) => {
    if (dispatch.action === 'skipped') return false;
    if (dispatch.action === 'woken' && activePartnerIds.has(dispatch.partnerId)) return false;
    return true;
  });
}
