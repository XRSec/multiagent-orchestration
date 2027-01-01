/**
 * Purpose: HTTP REST route builder for Track T77 Group Lead dispatch queue, pending worker questions, and verify lock snapshot.
 * Context: Exposes GET /api/conversations/:id/dispatch-jobs on DaemonHttpServer.
 * Exports/Usage: Export buildDispatchRoutes from './dispatch-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import type { DaemonServiceFacade, DispatchJobRecord, DispatchJobsSnapshot } from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

const DEFAULT_DISPATCH_JOBS_LIMIT = 100;
const MAX_DISPATCH_JOBS_LIMIT = 1000;
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function emptySnapshot(conversationId: string): DispatchJobsSnapshot {
  return {
    conversationId,
    jobs: [],
    pendingQuestions: [],
    verifyLock: null,
  };
}

function capDispatchJobs(jobs: readonly DispatchJobRecord[], limit: number): readonly DispatchJobRecord[] {
  if (jobs.length <= limit) return jobs;
  const active: DispatchJobRecord[] = [];
  const terminal: DispatchJobRecord[] = [];
  for (const job of jobs) {
    if (TERMINAL_JOB_STATUSES.has(job.status)) terminal.push(job);
    else active.push(job);
  }
  if (active.length >= limit) return active;
  const remaining = limit - active.length;
  terminal.sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt));
  return [...active, ...terminal.slice(0, remaining)];
}

function parseDispatchLimit(url: URL): number | null {
  const all = url.searchParams.get('all');
  if (all === '1' || all === 'true') return null;
  const raw = Number(url.searchParams.get('limit'));
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_DISPATCH_JOBS_LIMIT) : DEFAULT_DISPATCH_JOBS_LIMIT;
}

export function buildDispatchRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson } = helpers;
  return [
    route('GET', '/api/conversations/:id/dispatch-jobs', ({ res, url }, params) => {
      const snapshot = facade.getConversationDispatchJobs
        ? facade.getConversationDispatchJobs(params.id)
        : emptySnapshot(params.id);
      const limit = parseDispatchLimit(url);
      const jobs = limit === null ? snapshot.jobs : capDispatchJobs(snapshot.jobs, limit);
      sendJson(res, 200, { ok: true, data: jobs === snapshot.jobs ? snapshot : { ...snapshot, jobs } });
    }),
  ];
}
