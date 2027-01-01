/** Purpose: Expose the five session-bound memory curation operations.
 * Context: The daemon supplies all target identity, scope enforcement, and authorization.
 * Exports: CurationReadDeltaInput, CurationMemoryBudgetSummary, CurationReadDeltaResult, CurationReadActiveMemoryResult, GroupDigestPatch, PartnerMemoryCurationOp, CurationAdvanceWatermarkInput, CurationAdvanceWatermarkResult, MemoryCurationToolBridge, createCurationTools, CurationTools.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS), ./input-guards.ts, ./tool-schemas.ts. */
import { attachSchemaHintToError, guardCurationInput } from './input-guards.ts';
import { CURATION_TOOL_SCHEMAS } from './tool-schemas.ts';

export interface CurationReadDeltaInput {
  readonly limit?: number;
  readonly offset?: number;
  readonly maxBytes?: number;
  readonly includeMemories?: boolean;
}

export interface CurationMemoryBudgetSummary {
  readonly activeCount: number;
  readonly activeBytes: number;
  readonly softLimitBytes: number;
  readonly hardLimitBytes: number;
  readonly overSoftLimit: boolean;
  readonly overHardLimit: boolean;
}

export interface CurationReadDeltaResult {
  readonly evidence: readonly Record<string, unknown>[];
  readonly memories?: unknown;
  readonly budget: CurationMemoryBudgetSummary;
  readonly snapshotBound: string;
  readonly lastEvidenceId: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly total: number;
  readonly hasMore: boolean;
  readonly hasBacklog: boolean;
  readonly remainingCount: number;
  readonly truncatedCount: number;
}

export interface CurationReadActiveMemoryResult {
  readonly scope: { readonly mode: 'group' | 'partner'; readonly targetId: string };
  readonly memories: unknown;
  readonly budget: CurationMemoryBudgetSummary;
}

export type GroupDigestPatch =
  | { readonly op: 'ADD'; readonly scopeType?: 'group'; readonly keyId?: string; readonly prefix?: 'S'; readonly content: string }
  | { readonly op: 'SUPERSEDE'; readonly scopeType?: 'group'; readonly targetKeyId: string; readonly newKeyId?: string; readonly prefix?: 'S'; readonly content: string }
  | { readonly op: 'REVOKE'; readonly scopeType?: 'group'; readonly targetKeyId: string; readonly prefix?: 'S' };

export interface PartnerMemoryCurationOp {
  readonly op: 'UPSERT' | 'REVOKE';
  readonly tier: 'dm' | 'group_private';
  readonly category?: 'decision' | 'fact' | 'workflow' | 'preference';
  readonly keyId: string;
  readonly content?: string;
  readonly conversationId?: string;
}

export interface CurationAdvanceWatermarkInput {
  readonly snapshotBound?: string;
}

export interface CurationAdvanceWatermarkResult {
  readonly advanced: true;
  readonly lastReviewedAt: string;
  readonly lastReviewedId: string;
  readonly hasBacklog: boolean;
  readonly remainingCount: number;
}

export interface MemoryCurationToolBridge {
  readDelta(input?: CurationReadDeltaInput): CurationReadDeltaResult;
  readActiveMemory(): CurationReadActiveMemoryResult;
  patchGroupDigests(input: { patches: readonly GroupDigestPatch[] }): {
    digests: unknown[];
    budget: CurationMemoryBudgetSummary;
    warnings?: string[];
  };
  patchPartnerMemories(input: { ops: readonly PartnerMemoryCurationOp[] }): {
    memories: unknown[];
    budget: CurationMemoryBudgetSummary;
    warnings?: string[];
  };
  advanceWatermark(input?: CurationAdvanceWatermarkInput): CurationAdvanceWatermarkResult;
}

async function invokeCurationTool<T>(toolName: string, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw attachSchemaHintToError(toolName, err);
  }
}

export function createCurationTools(bridge: MemoryCurationToolBridge) {
  return {
    curation_read_delta: (input?: CurationReadDeltaInput) =>
      invokeCurationTool('curation_read_delta', () => {
        guardCurationInput('curation_read_delta', input, true);
        return bridge.readDelta(input);
      }),
    curation_read_active_memory: (input?: Record<string, never>) =>
      invokeCurationTool('curation_read_active_memory', () => {
        guardCurationInput('curation_read_active_memory', input, true);
        return bridge.readActiveMemory();
      }),
    curation_patch_group_digests: (input: { patches: readonly GroupDigestPatch[] }) =>
      invokeCurationTool('curation_patch_group_digests', () => {
        guardCurationInput('curation_patch_group_digests', input);
        return bridge.patchGroupDigests(input);
      }),
    curation_patch_partner_memories: (input: { ops: readonly PartnerMemoryCurationOp[] }) =>
      invokeCurationTool('curation_patch_partner_memories', () => {
        guardCurationInput('curation_patch_partner_memories', input);
        return bridge.patchPartnerMemories(input);
      }),
    curation_advance_watermark: (input?: CurationAdvanceWatermarkInput) =>
      invokeCurationTool('curation_advance_watermark', () => {
        guardCurationInput('curation_advance_watermark', input, true);
        return bridge.advanceWatermark(input);
      }),
    describe_tools: (input?: { names?: readonly string[] }) =>
      invokeCurationTool('describe_tools', () => {
        guardCurationInput('describe_tools', input, true);
        const names = input?.names;
        const tools = Object.values(CURATION_TOOL_SCHEMAS).filter((t) => !names?.length || names.includes(t.name));
        return { tools };
      }),
  };
}
export type CurationTools = ReturnType<typeof createCurationTools>;
