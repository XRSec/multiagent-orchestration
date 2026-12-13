/**
 * Purpose: Barrel entrypoint for daemon-server integrated terminal and detached terminal-worker broker modules.
 * Context: Re-exports PtyManager, broker-backed factory, OSC parser, coalescer, shell resolver, and broker RPC/CLI types.
 * Exports/Usage: Import terminal primitives and broker client/server helpers from './terminal/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
export * from './pty-manager.ts';
export * from './pty-helpers.ts';
export * from './osc-parser.ts';
export * from './output-coalescer.ts';
export * from './shell-resolver.ts';
export * from './broker/terminal-broker-protocol.ts';
export * from './broker/terminal-broker-server.ts';
export * from './broker/terminal-broker-client.ts';
export * from './broker/terminal-broker-adapter.ts';
