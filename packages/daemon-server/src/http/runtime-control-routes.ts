/**
 * Purpose: HTTP REST route builders for runtime broker restart and daemon reload endpoints.
 * Context: Keeps daemon-http-server.ts within <= 500 lines while exposing T55 runtime lifecycle controls.
 * Exports/Usage: Export buildRuntimeControlRoutes and RuntimeControlRoutesOptions from './runtime-control-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ../orchestrator/runtime-control-service.ts.
 */
import { PublishNotificationInputSchema, RestartBrokerInputSchema, type DaemonServiceFacade } from '../contracts.ts';
import { ActiveSessionsExistError, scheduleDaemonReload } from '../orchestrator/runtime-control-service.ts';
import {
  RuntimeUpdateService,
  TriggerRuntimeUpdateInputSchema,
  UpdateCommandFailedError,
  UpdateInProgressError,
  WorktreeDirtyError,
} from '../orchestrator/runtime-update-service.ts';
import { buildMaintenanceRoutes } from './maintenance-routes.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export interface RuntimeControlRoutesOptions {
  readonly onRestartDaemon?: () => Promise<void> | void;
  readonly runtimeUpdateService?: RuntimeUpdateService;
  readonly webUiDistDir?: string | false;
  readonly stateDir?: string;
}

function isActiveSessionsExistError(
  err: unknown,
): err is { message: string; activeSessions: number; code: 'ACTIVE_SESSIONS_EXIST' } {
  if (err instanceof ActiveSessionsExistError) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; activeSessions?: unknown };
  return candidate.code === 'ACTIVE_SESSIONS_EXIST' && typeof candidate.activeSessions === 'number';
}

function buildBrokerRestartHandler(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return route('POST', '/api/runtime/restart-broker', async ({ req, res }) => {
    const body = parseSchema(RestartBrokerInputSchema, await readJsonBody(req));
    if (!facade.restartBroker) {
      sendJson(res, 501, {
        ok: false,
        error: { code: 'NOT_IMPLEMENTED', message: 'Broker restart is unavailable on this facade.' },
      });
      return;
    }
    try {
      sendJson(res, 200, { ok: true, data: await facade.restartBroker(body) });
    } catch (err) {
      if (isActiveSessionsExistError(err)) {
        sendJson(res, 409, {
          ok: false,
          error: { code: 'ACTIVE_SESSIONS_EXIST', message: err.message, activeSessions: err.activeSessions },
        });
        return;
      }
      throw err;
    }
  });
}

function buildUpdateTriggerHandler(
  updateService: RuntimeUpdateService,
  helpers: HttpRouteHelpers,
  onRestartDaemon?: () => Promise<void> | void,
): RouteDef {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return route('POST', '/api/runtime/update', async ({ req, res }) => {
    const body = parseSchema(TriggerRuntimeUpdateInputSchema, await readJsonBody(req));
    try {
      const data = await updateService.triggerUpdate(body, () => {
        scheduleDaemonReload(res, onRestartDaemon);
      });
      sendJson(res, data.restarted ? 202 : 200, { ok: true, data });
    } catch (err) {
      if (err instanceof UpdateInProgressError || err instanceof WorktreeDirtyError) {
        sendJson(res, 409, { ok: false, error: { code: err.code, message: err.message } });
        return;
      }
      if (err instanceof UpdateCommandFailedError) {
        sendJson(res, 500, { ok: false, error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
  });
}

function buildNotificationPublishHandler(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return route('POST', '/api/notifications', async ({ req, res }) => {
    const body = parseSchema(PublishNotificationInputSchema, await readJsonBody(req));
    if (!facade.publishNotification) {
      sendJson(res, 501, {
        ok: false,
        error: { code: 'NOT_IMPLEMENTED', message: 'Notifications are unavailable on this facade.' },
      });
      return;
    }
    sendJson(res, 200, { ok: true, data: facade.publishNotification(body) });
  });
}

export function buildRuntimeControlRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  options?: RuntimeControlRoutesOptions,
): RouteDef[] {
  const { route, sendJson, readJsonBody } = helpers;
  const updateService =
    options?.runtimeUpdateService ??
    new RuntimeUpdateService({
      webUiDistDir: typeof options?.webUiDistDir === 'string' ? options.webUiDistDir : undefined,
    });
  return [
    buildBrokerRestartHandler(facade, helpers),
    route('POST', '/api/runtime/restart-daemon', async ({ req, res }) => {
      await readJsonBody(req);
      sendJson(res, 202, { ok: true, data: scheduleDaemonReload(res, options?.onRestartDaemon) });
    }),
    route('GET', '/api/runtime/update-status', async ({ res }) => {
      sendJson(res, 200, { ok: true, data: await updateService.getStatus() });
    }),
    buildUpdateTriggerHandler(updateService, helpers, options?.onRestartDaemon),
    buildNotificationPublishHandler(facade, helpers),
    ...buildMaintenanceRoutes(facade, helpers, { stateDir: options?.stateDir }),
  ];
}
