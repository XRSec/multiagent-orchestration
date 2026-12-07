/**
 * Purpose: Public barrel exports for @multiagent/agent-bridge daemon runtime components.
 * Context: Exposes SessionEventReplayLog and DaemonSessionSupervisor without leaking internal state.
 * Exports/Usage: Import daemon primitives from './daemon/index.ts'.
 * Prerequisites: Node >= 22.18.0 with erasableSyntaxOnly TypeScript support.
 */
export {
  DaemonSessionSupervisor,
  SessionEventReplayLog,
  type NormalizedTurnEventInput,
  type SessionEventSubscribeOptions,
} from './session-supervisor.ts';
