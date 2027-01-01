/** Purpose: Resolve the next unvisited Smart Route source for one managed child run.
 * Context: Rebuild engine-specific isolation from the target, never from the old provider environment.
 * Usage: Called after same-source AGY account recovery when no healthy pool account remains. */
import type { ManagedHarnessRunRecord, SmartRouteRecord } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { createEngineRouteSourceMetricsResolver, findNextRouteFailoverTarget } from '../engines/model-harness-router.ts';
import { buildSmartRouteSourceKey, isRecoverableRoutingError } from '../engines/smart-route-resolver.ts';
import { createManagedRouteSourceAvailabilityChecker, resolveManagedHarnessModelAndEnv } from './managed-harness-routing.ts';

export interface ManagedFailure { code: string; message: string }

export function managedLaunchFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'LAUNCH_FAILED';
  return { kind: 'launch_error' as const, code, message };
}

const STREAM_DROP_RE = /\b(?:Server error|Connection closed)\s+mid-response\b/i;

export function recoverableManagedFailure(error: ManagedFailure): ManagedFailure | null {
  if (isRecoverableRoutingError(error.code, error.message)) return error;
  const raw = `${error.code} ${error.message}`;
  if (/aborted|cancelled|permission denied|invalid argument|context[_ ]length/i.test(raw)) return null;
  if (/\b(?:http|status|api error)[_ :=-]+5\d{2}\b/i.test(raw) || /^5\d{2}$/.test(error.code)) return { ...error, code: 'HTTP_503' };
  if (STREAM_DROP_RE.test(raw) || error.code === 'STREAM_INTERRUPTED') return { ...error, code: 'STREAM_INTERRUPTED' };
  if (/TURN_STALLED/i.test(raw)) return { ...error, code: 'timeout' };
  if (/invalid[_ ]api[_ ]key|unauthorized|auth[_ ]expired/i.test(raw)) return { ...error, code: 'HTTP_401' };
  return null;
}

export function nextManagedRouteSource(run: ManagedHarnessRunRecord, error: ManagedFailure,
  attemptedRouteSourceKeys: Set<string>, routes: readonly SmartRouteRecord[], engineService?: EngineService) {
  if (!run.routeId || !run.routeSourceKey) return null;
  const route = routes.find(r => r.id === run.routeId);
  if (!route) return null;
  attemptedRouteSourceKeys.add(run.routeSourceKey);
  const available = createManagedRouteSourceAvailabilityChecker(engineService);
  const metrics = createEngineRouteSourceMetricsResolver(engineService);
  const routingError = error.code === 'STREAM_INTERRUPTED' && !isRecoverableRoutingError(error.code, error.message)
    ? { ...error, code: 'econnreset' }
    : error;
  for (let i = 0; i < route.sources.length; i += 1) {
    const hit = findNextRouteFailoverTarget({ routeModelId: `route:${route.id}`, visitedKeys: attemptedRouteSourceKeys },
      routes, routingError, available, metrics);
    if (!hit) return null;
    const target = hit.nextTarget;
    attemptedRouteSourceKeys.add(target.sourceKey);
    const sources = route.sources.filter(source => buildSmartRouteSourceKey(source) === target.sourceKey);
    try {
      const resolved = resolveManagedHarnessModelAndEnv({ harness: target.engine, routeId: route.id,
        smartRoutes: [{ ...route, sources }], engineService });
      return {
        ...resolved,
        ...(target.effortLevel ? { effortLevel: target.effortLevel } : {}),
        modelSource: run.modelSource,
        requestedModel: run.requestedModel ?? null,
      };
    } catch {
      // A credential may have disappeared between ranking and launch isolation.
    }
  }
  return null;
}
