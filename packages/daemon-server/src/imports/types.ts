/**
 * Purpose: Frozen domain types and root-path resolvers for multi-source session imports and handoffs.
 * Context: Supports lock-free scanning and full trajectory parsing across Antigravity Desktop, Antigravity CLI, and Claude Code.
 * Exports/Usage: Import types and resolveImportSourceRoots from './types.ts' or './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import os from 'node:os';
import path from 'node:path';
import type { HarnessId, NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import type { TurnTrajectorySegment } from '../orchestrator/turn-segments.ts';

export type ImportSourceId = 'antigravity' | 'claude';
export type LegacyImportSourceId = ImportSourceId | 'antigravity-cli' | 'claude-code';

export function normalizeImportSourceId(source: LegacyImportSourceId): ImportSourceId {
  if (source === 'antigravity-cli') return 'antigravity';
  if (source === 'claude-code') return 'claude';
  return source;
}

export interface MessageTrajectoryMeta {
  readonly status?: 'completed' | 'failed' | 'running' | 'aborted';
  readonly thinking?: string;
  readonly durationMs?: number;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly model?: string;
  readonly agentName?: string | null;
  readonly stepCount?: number;
  readonly toolCalls: readonly NormalizedToolCall[];
  readonly segments?: readonly TurnTrajectorySegment[];
  readonly interrupted?: boolean;
  readonly interruptReason?: string;
}

export interface ImportCandidateSummary {
  readonly source: ImportSourceId;
  readonly externalId: string;
  readonly title: string;
  readonly cwd: string;
  readonly detectedAgent: string | null;
  readonly model: string | null;
  readonly appDataDir?: string;
  readonly variantLabel?: string;
  readonly stepCount: number;
  readonly updatedAt: string;
  readonly alreadyImported: boolean;
  readonly importedConversationId?: string;
}

export type ParsedImportedMessageMeta = {
  trajectory?: MessageTrajectoryMeta;
  importedFrom: {
    source: ImportSourceId;
    externalId: string;
  };
};

export interface ParsedImportedMessage {
  readonly senderKind: 'user' | 'partner';
  readonly senderId: string;
  readonly content: string;
  readonly createdAt: string;
  readonly turnId?: string;
  readonly meta?: ParsedImportedMessageMeta;
}

export interface ParsedSessionBundle {
  readonly candidate: Omit<ImportCandidateSummary, 'alreadyImported' | 'importedConversationId'>;
  readonly harness: HarnessId;
  readonly useDefaultAgent: boolean;
  readonly resolvedPartnerId: string;
  readonly messages: readonly ParsedImportedMessage[];
  readonly totalToolCallCount: number;
  readonly totalThinkingChars: number;
}

export interface ImportSourceRoots {
  readonly stateDir?: string;
  readonly geminiRootDir?: string;
  readonly antigravityDesktopDir?: string;
  readonly antigravityCliDir?: string;
  readonly claudeProjectsDir?: string;
  readonly geminiAgentsDir?: string;
}

export interface ResolvedImportSourceRoots {
  readonly stateDir?: string;
  readonly geminiRootDir: string;
  readonly antigravityDesktopDir: string;
  readonly antigravityCliDir: string;
  readonly claudeProjectsDir: string;
  readonly geminiAgentsDir: string;
  readonly explicitAntigravityOnly: boolean;
}

export interface ScanImportCandidatesOptions {
  readonly roots?: ImportSourceRoots;
  readonly includeInternal?: boolean;
  readonly importedExternalIds?: ReadonlyMap<string, string>;
}

export interface ResolvedPartnerSeed {
  readonly partnerId: string;
  readonly name: string;
  readonly description: string;
  readonly soulMarkdown: string;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly modelOverride: string | null;
  readonly hasGlobalAgentFile: boolean;
  readonly useDefaultAgent: boolean;
}

export interface HandoffHistoryTurn {
  readonly senderKind: 'user' | 'partner' | 'system';
  readonly senderId: string;
  readonly content: string;
  readonly createdAt?: string;
  readonly meta?: {
    readonly trajectory?: MessageTrajectoryMeta;
  };
}

export interface BuildDeterministicHandoffInput {
  readonly cwd: string;
  readonly newUserMessage: string;
  readonly history: readonly HandoffHistoryTurn[];
  readonly sourceEngineLabel?: string;
  readonly targetEngineLabel?: string;
  readonly maxChars?: number;
}

export function resolveImportSourceRoots(roots: ImportSourceRoots = {}): ResolvedImportSourceRoots {
  const home = os.homedir();
  const geminiRootDir = roots.geminiRootDir ?? path.join(home, '.gemini');
  const explicitAntigravityOnly =
    !roots.geminiRootDir && Boolean(roots.antigravityDesktopDir || roots.antigravityCliDir);
  return {
    stateDir: roots.stateDir ? path.resolve(roots.stateDir) : undefined,
    geminiRootDir,
    antigravityDesktopDir: roots.antigravityDesktopDir ?? path.join(geminiRootDir, 'antigravity'),
    antigravityCliDir: roots.antigravityCliDir ?? path.join(geminiRootDir, 'antigravity-cli'),
    claudeProjectsDir: roots.claudeProjectsDir ?? path.join(home, '.claude', 'projects'),
    geminiAgentsDir: roots.geminiAgentsDir ?? path.join(geminiRootDir, 'config', 'agents'),
    explicitAntigravityOnly,
  };
}
