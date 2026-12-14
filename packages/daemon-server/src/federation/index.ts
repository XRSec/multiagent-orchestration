/**
 * Purpose: Barrel exports for @multiagent/daemon-server federation identity, protocol, store, WS mesh, and REST attachment.
 * Context: Provides a clean module boundary for daemon-http-server.ts and Wave 15A/16 integration hooks.
 * Exports/Usage: Import federation classes, protocol helpers, and createFederationHttpAttachment from '../federation/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
export * from './node-identity.ts';
export * from './federation-protocol.ts';
export * from './federation-store.ts';
export * from './federation-ws-gateway.ts';
export * from './federation-peer-client.ts';
export * from './federation-routes.ts';
export * from './federated-routing.ts';
export * from './cross-node-permission-guard.ts';
export * from './federation-service.ts';
