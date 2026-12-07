/**
 * Purpose: Barrel entrypoint for @multiagent/daemon-server HTTP REST and SSE transport modules.
 * Context: Re-exports loopback-guarded HTTP server factory, Host header guard, static UI handler, and SSE stream hub.
 * Exports/Usage: Import { createDaemonHttpServer, createSseHub, handleSseStreamRequest, isLoopbackHostHeader } from './http/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export {
  createDaemonHttpServer,
  isLoopbackHostHeader,
  type DaemonHttpServer,
  type DaemonHttpServerAddress,
  type DaemonHttpServerOptions,
} from './daemon-http-server.ts';
export {
  buildSettingsAndPartnerCrudRoutes,
  type HttpRouteHelpers,
  type RouteDef,
  type RouteHandler,
  type RouteParams,
  type RouteRequestContext,
} from './settings-partner-routes.ts';
export { buildCapabilityRoutes } from './capability-routes.ts';
export { buildBlackboardRoutes } from './blackboard-routes.ts';
export { createStaticUiHandler, type StaticUiHandler } from './static-ui-handler.ts';
export {
  createSseHub,
  handleSseStreamRequest,
  resolveAfterSeq,
  type SseHub,
  type SseStreamOptions,
} from './sse-hub.ts';
