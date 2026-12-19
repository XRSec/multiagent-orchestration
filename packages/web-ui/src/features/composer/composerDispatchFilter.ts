/**
 * Purpose: Pure dispatch-receipt visibility filter suppressing skipped and woken badges below ComposerBar.
 * Context: Keeps composerModel.ts <= 500 lines and omits @partner · 已跳过 / @partner · 已唤醒 / Woken receipts regardless of partner activity.
 * Exports/Usage: Export filterVisibleComposerDispatches from './composerDispatchFilter.ts', './composerModel.ts', and './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../../types/index.ts.
 */
import type { ActivePartnerTurn, MessageDispatchResult } from '../../types/index.ts';

/** Removes skipped and woken dispatch receipts regardless of partner turn activity, keeping queued and steered badges. */
export function filterVisibleComposerDispatches(
  dispatches: readonly MessageDispatchResult[],
  _runningTurns: readonly Pick<ActivePartnerTurn, 'partnerId' | 'status'>[] = [],
): MessageDispatchResult[] {
  if (dispatches.length === 0) return [];
  return dispatches.filter((dispatch) => dispatch.action !== 'skipped' && dispatch.action !== 'woken');
}
