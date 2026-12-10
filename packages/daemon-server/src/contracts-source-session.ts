/**
 * Purpose: Frozen Track T87 wire contracts, Zod schemas, and facade types for native source-session materialization.
 * Context: Re-exported by ./contracts.ts for SourceSessionOpenerService, source-session-routes, and Web UI clients.
 * Exports/Usage: Import OpenSourceSessionBodySchema, OpenSourceSessionInput, OpenSourceSessionResult, DaemonSourceSessionFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import { HarnessIdSchema, PartnerIdSchema, type HarnessId } from '@multiagent/agent-bridge/contracts';
import type { ConversationRecord } from './contracts.ts';
import type { SessionTrajectoryReadResult } from './imports/trajectory-cache-reader.ts';

export const OpenSourceSessionBodySchema = z.object({
  partnerId: PartnerIdSchema,
  externalSessionId: z.string().trim().min(1).optional(),
  harness: HarnessIdSchema.optional(),
  messageId: z.string().trim().min(1).optional(),
  threadId: z.string().trim().min(1).nullable().optional(),
});

export type OpenSourceSessionBody = z.input<typeof OpenSourceSessionBodySchema>;

export interface OpenSourceSessionInput {
  readonly groupId: string;
  readonly partnerId: string;
  readonly externalSessionId?: string;
  readonly harness?: HarnessId;
  readonly messageId?: string;
  readonly threadId?: string | null;
}

export interface OpenSourceSessionResult {
  readonly conversation: ConversationRecord;
  readonly targetMessageId: string | null;
  readonly syncedCount: number;
  readonly externalSessionId: string | null;
  readonly isHistorical: boolean;
}

export interface SourceSessionTrajectoryReader {
  readSessionTrajectory(req: { harness: HarnessId; externalSessionId: string }): SessionTrajectoryReadResult;
}

export interface DaemonSourceSessionFacade {
  openSourceSession?(
    input: OpenSourceSessionInput,
    trajectoryReader?: { readSessionTrajectory(req: { harness: HarnessId; externalSessionId: string }): SessionTrajectoryReadResult },
  ): Promise<OpenSourceSessionResult>;
}
