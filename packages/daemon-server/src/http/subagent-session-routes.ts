/**
 * Purpose: HTTP REST route builder for live Claude CLI subagent session inspection.
 * Context: Exposes POST /api/subagents/claude-session using deterministic disk correlation and live JSONL parsing.
 * Exports/Usage: Export buildSubagentSessionRoutes and ClaudeSubagentSessionRequestSchema from './subagent-session-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, and ../imports/claude-cli-subagent-resolver.ts.
 */
import { z } from 'zod';
import type { DaemonServiceFacade } from '../contracts.ts';
import { resolveClaudeCliSubagentSession } from '../imports/claude-cli-subagent-resolver.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export const ClaudeSubagentSessionRequestSchema = z.object({
  cwd: z.string().optional(),
  sessionId: z.string().optional(),
  command: z.string().optional(),
  agentType: z.string().optional(),
  promptSnippet: z.string().optional(),
  startedAt: z.string().optional(),
});

export interface SubagentSessionRoutesOptions {
  readonly claudeProjectsDir?: string;
}

function readDefaultCwd(facade: DaemonServiceFacade): string | undefined {
  try {
    return facade.getSettings().defaultCwd;
  } catch {
    return undefined;
  }
}

export function buildSubagentSessionRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  options?: SubagentSessionRoutesOptions,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/subagents/claude-session', async ({ req, res }) => {
      const input = parseSchema(ClaudeSubagentSessionRequestSchema, await readJsonBody(req));
      const snapshot = resolveClaudeCliSubagentSession(input, {
        claudeProjectsDir: options?.claudeProjectsDir,
        defaultCwd: readDefaultCwd(facade),
      });
      sendJson(res, 200, { ok: true, data: snapshot });
    }),
  ];
}
