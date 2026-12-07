/**
 * Purpose: Frozen Track T17 wire contracts for caller identity, conversation origin, companion distill-mode gating, and external MCP.
 * Context: Re-exported by ./contracts.ts while keeping contracts.ts <= 500 lines.
 * Exports/Usage: Export ConversationOrigin*, CallerIdentity, DistillMode*, SetDistillMode*, and DaemonMcpCallerFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax) and zod.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';

export const CONVERSATION_ORIGINS = ['human', 'api', 'mcp', 'routine', 'system'] as const;
export type ConversationOrigin = (typeof CONVERSATION_ORIGINS)[number];
export const ConversationOriginSchema = z.enum(CONVERSATION_ORIGINS);

export interface CallerIdentity {
  readonly kind: ConversationOrigin;
  readonly callerId: string;
}

export const DISTILL_MODES = ['auto', 'off'] as const;
export type DistillMode = (typeof DISTILL_MODES)[number];
export const DistillModeSchema = z.enum(DISTILL_MODES);

export const SetDistillModeInputSchema = z.object({
  distillMode: DistillModeSchema,
  manual: z.boolean().optional(),
});

export type SetDistillModeInput = z.input<typeof SetDistillModeInputSchema>;

export interface SetDistillModeResult {
  readonly conversationId: string;
  readonly distillMode: DistillMode;
  readonly distillModeManualOff: boolean;
}

export interface DaemonMcpCallerFacade {
  setConversationDistillMode(
    conversationId: string,
    input: SetDistillModeInput,
  ): Promise<SetDistillModeResult>;
  handleRuntimeMcpHttpRequest?(
    req: IncomingMessage,
    res: ServerResponse,
    token: string,
  ): Promise<void>;
}
