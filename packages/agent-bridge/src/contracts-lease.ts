/**
 * Purpose: Compute-Lease session policy, turn metrics/peer activity, and launch-command re-exports.
 * Context: Extracted from contracts.ts to keep contract modules focused and within AST size limits.
 * Exports/Usage: Re-exported from './contracts.ts' and '@multiagent/agent-bridge/contracts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly compatible) and zod.
 */
import { z } from 'zod';

export * from './contracts-launch.ts';

export const TurnUsageMetricsSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  cacheCreationInputTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
  totalContextTokens: z.number().int().nonnegative().optional(),
});

export interface TurnUsageMetrics {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  contextWindow?: number;
  totalContextTokens?: number;
}

export const PeerActivityItemSchema = z.object({
  partnerId: z.string().min(1),
  conversationId: z.string().min(1),
  cwd: z.string().nullable(),
  latestEntrySeq: z.number().int().nonnegative(),
  fact: z.string(),
  inferredIntent: z.string().nullable().optional(),
  touchedFiles: z.array(z.string()),
  rawMessageId: z.string().nullable().optional(),
  createdAt: z.string().min(1),
});

export interface PeerActivityItem {
  partnerId: string;
  conversationId: string;
  cwd: string | null;
  latestEntrySeq: number;
  fact: string;
  inferredIntent?: string | null;
  touchedFiles: readonly string[];
  rawMessageId?: string | null;
  createdAt: string;
}

export const SessionRuntimeConfigPatchSchema = z.object({
  model: z.string().min(1).optional(),
  effortLevel: z.enum(['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  ultracode: z.boolean().optional(),
  fastMode: z.boolean().optional(),
  permissionMode: z.enum(['default', 'accept-edits', 'auto', 'bypass']).optional(),
});

export interface SessionRuntimeConfigPatch {
  readonly model?: string;
  readonly effortLevel?: 'default' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly ultracode?: boolean;
  readonly fastMode?: boolean;
  readonly permissionMode?: 'default' | 'accept-edits' | 'auto' | 'bypass';
}

export const HttpMcpServerSpecSchema = z.object({
  type: z.literal('http'),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  warmup: z.boolean().optional(),
});

export const StdioMcpServerSpecSchema = z.object({
  type: z.literal('stdio'),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
});

export const McpServerSpecSchema = z.discriminatedUnion('type', [
  HttpMcpServerSpecSchema,
  StdioMcpServerSpecSchema,
]);
export type HttpMcpServerSpec = z.infer<typeof HttpMcpServerSpecSchema>;
export type StdioMcpServerSpec = z.infer<typeof StdioMcpServerSpecSchema>;
export type McpServerSpec = z.infer<typeof McpServerSpecSchema>;

export const PartnerMcpConfigSchema = z.object({
  servers: z.record(z.string().min(1), McpServerSpecSchema),
});
export type PartnerMcpConfig = z.infer<typeof PartnerMcpConfigSchema>;

export const DEFAULT_HOT_LEASE_IDLE_MS = 1_200_000;
export const DEFAULT_HOT_LEASE_TOKEN_WATERMARK = 80_000;

export interface SessionLeasePolicy {
  readonly hotLeaseIdleMs: number;
  readonly idleRolloverMinTokens?: number;
  readonly tokenWatermark: number;
}

export const SessionLeasePolicySchema = z.object({
  hotLeaseIdleMs: z.number().int().positive().default(DEFAULT_HOT_LEASE_IDLE_MS),
  idleRolloverMinTokens: z.number().int().nonnegative().optional(),
  tokenWatermark: z.number().int().positive().default(DEFAULT_HOT_LEASE_TOKEN_WATERMARK),
});

export interface SessionLeaseState {
  readonly leaseEpoch: number;
  readonly lastActivityAtMs: number;
  readonly estimatedTokens: number;
  readonly runtimeEpochSha256: string;
}

export interface SessionLeaseEvaluationInput {
  readonly state: SessionLeaseState;
  readonly nowMs: number;
  readonly currentRuntimeEpochSha256: string;
  readonly policy?: Partial<SessionLeasePolicy>;
}

export type SessionLeaseDecision =
  | {
      readonly action: 'REUSE';
      readonly leaseEpoch: number;
    }
  | {
      readonly action: 'SUPERSEDE';
      readonly leaseEpoch: number;
      readonly nextLeaseEpoch: number;
      readonly reason: 'idle_expired' | 'token_watermark' | 'runtime_drift';
    };

export function evaluateSessionLease(
  input: SessionLeaseEvaluationInput,
): SessionLeaseDecision {
  const hotLeaseIdleMs = input.policy?.hotLeaseIdleMs ?? DEFAULT_HOT_LEASE_IDLE_MS;
  const tokenWatermark = input.policy?.tokenWatermark ?? DEFAULT_HOT_LEASE_TOKEN_WATERMARK;
  const { state } = input;

  if (state.runtimeEpochSha256 !== input.currentRuntimeEpochSha256) {
    return {
      action: 'SUPERSEDE',
      leaseEpoch: state.leaseEpoch,
      nextLeaseEpoch: state.leaseEpoch + 1,
      reason: 'runtime_drift',
    };
  }

  if (input.nowMs - state.lastActivityAtMs >= hotLeaseIdleMs) {
    return {
      action: 'SUPERSEDE',
      leaseEpoch: state.leaseEpoch,
      nextLeaseEpoch: state.leaseEpoch + 1,
      reason: 'idle_expired',
    };
  }

  if (state.estimatedTokens >= tokenWatermark) {
    return {
      action: 'SUPERSEDE',
      leaseEpoch: state.leaseEpoch,
      nextLeaseEpoch: state.leaseEpoch + 1,
      reason: 'token_watermark',
    };
  }

  return {
    action: 'REUSE',
    leaseEpoch: state.leaseEpoch,
  };
}
