/**
 * Purpose: Retires live pooled Antigravity sessions on account logout and extracts structured auth diagnostics on prompt dispatch errors.
 * Context: Bridges EngineService logout callbacks and AgyAuthError diagnostics into PartnerSessionPool without bloating session-pool.ts.
 * Exports/Usage: Export retirePooledAgyAccountSessions and resolveSendPromptErrorDetails from './agy-session-retirement.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ./scope-turn-handler.ts.
 */
import { extractAgyAuthDiagnostics } from '@multiagent/agent-bridge';
import type { AgyAuthErrorDiagnostics, AgyReauthKind } from '@multiagent/agent-bridge/contracts';
import type { PooledScopeSession } from './scope-turn-handler.ts';

export interface RetireAgySessionsDeps {
  readonly sessions: ReadonlyMap<string, PooledScopeSession>;
  readonly closeScopeSession: (scopeKey: string) => Promise<void>;
}

export async function retirePooledAgyAccountSessions(
  deps: RetireAgySessionsDeps,
  accountId: string,
): Promise<number> {
  const trimmed = accountId.trim();
  if (!trimmed) return 0;
  const targets: string[] = [];
  for (const [scopeKey, pooled] of deps.sessions.entries()) {
    if (
      pooled.harness === 'agy' &&
      pooled.agyAccountId === trimmed &&
      pooled.handle.getState().state !== 'closed'
    ) {
      targets.push(scopeKey);
    }
  }
  let retired = 0;
  for (const scopeKey of targets) {
    try {
      await deps.closeScopeSession(scopeKey);
      retired += 1;
    } catch {
      // Continue retiring remaining live sessions bound to the logged-out account.
    }
  }
  return retired;
}

export interface SendPromptErrorDetails {
  readonly code: string;
  readonly message: string;
  readonly reauthRequired?: boolean;
  readonly reauthKind?: AgyReauthKind;
  readonly authDiagnostics?: AgyAuthErrorDiagnostics;
}

export function resolveSendPromptErrorDetails(
  harness: PooledScopeSession['harness'],
  err: unknown,
): SendPromptErrorDetails {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const authDiagnostics = harness === 'agy' ? extractAgyAuthDiagnostics(err) : undefined;
  if (!authDiagnostics) {
    return { code: 'PROMPT_DISPATCH_FAILED', message: rawMsg };
  }
  return {
    code: authDiagnostics.code,
    message: authDiagnostics.message || rawMsg,
    reauthRequired: authDiagnostics.requiresReauth,
    reauthKind: authDiagnostics.reauthKind,
    authDiagnostics,
  };
}
