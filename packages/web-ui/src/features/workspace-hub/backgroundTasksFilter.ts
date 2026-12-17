/**
 * Purpose: Search filter and counter helpers for collected background tasks.
 * Context: Extracted from backgroundTasksModel.ts to keep every module <= 500 lines and evaluate i18n.t() dynamically.
 * Exports/Usage: Export filterBackgroundTasks and countRunningBackgroundTasks; re-exported via ./backgroundTasksModel.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../i18n/index.ts, ./backgroundTasksModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { BackgroundTaskItem, BackgroundTasksSummary } from './backgroundTasksModel.ts';

function matchesSearchTerms(item: BackgroundTaskItem, terms: readonly string[]): boolean {
  const haystack = [
    item.title,
    item.command,
    item.role,
    item.model,
    item.resolvedModel,
    item.harness,
    item.status,
    item.description,
    item.liveAction,
    item.brokerManaged ? `${i18n.t('workspace:tasks.searchBrokerManagedKeyword')} broker managed` : '',
  ]
    .filter((v): v is string => Boolean(v))
    .join(' ')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function filterBackgroundTasks(summary: BackgroundTasksSummary, query: string): BackgroundTasksSummary {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return summary;
  const running = summary.running.filter((item) => matchesSearchTerms(item, terms));
  const finished = summary.finished.filter((item) => matchesSearchTerms(item, terms));
  return {
    running,
    finished,
    totalCount: running.length + finished.length,
    runningCount: running.length,
  };
}

export function countRunningBackgroundTasks(summary: BackgroundTasksSummary): number {
  return summary.runningCount;
}
