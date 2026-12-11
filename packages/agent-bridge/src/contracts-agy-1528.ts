/**
 * Purpose: Frozen Track T89 contracts for Antigravity CLI 1.5.28 ACP auth diagnostics, native session/fork, and model fallback notices.
 * Context: Re-exported via ./contracts.ts and ./index.ts so @multiagent/agent-bridge, @multiagent/daemon-server, and @multiagent/web-ui share one source of truth.
 * Exports/Usage: Import AgyReauthKind, AgyAuthErrorDiagnostics, AgyForkCapabilities, ForkExternalSessionRequest/Result, and AgyModelFallbackNotice.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS).
 */

export const AGY_REAUTH_KINDS = [
  'invalid_rapt',
  'invalid_grant',
  'adc_missing',
  'token_expired',
  'auth_rejected',
] as const;

export type AgyReauthKind = (typeof AGY_REAUTH_KINDS)[number];

export interface AgyAuthErrorDiagnostics {
  readonly code: string;
  readonly rpcCode?: number;
  readonly reason: string;
  readonly requiresReauth: boolean;
  readonly reauthKind: AgyReauthKind;
  readonly message: string;
  readonly verificationUrl?: string;
}

export interface AgyForkCapabilities {
  readonly supportsNativeFork: boolean;
  readonly supportsTurnLevelFork: boolean;
}

export interface AgyModelFallbackNotice {
  readonly requestedModelId: string;
  readonly resolvedModelId: string;
  readonly reason?: string;
}

export interface ForkExternalSessionRequest {
  readonly sourceExternalSessionId: string;
  readonly cwd?: string;
  readonly forkAtMessageId?: string;
}

export interface ForkExternalSessionResult {
  readonly externalSessionId: string;
  readonly mode: 'native-turn' | 'native-latest';
  readonly resolvedModelId?: string;
  readonly requestedModelId?: string;
  readonly modelFallbackNotice?: AgyModelFallbackNotice;
}
