/**
 * Purpose: Type definitions for MBot's self-owned capability pool (.mbot/skills and .mbot/mcp.json) and local importer.
 * Context: Supports Phase 7 Module B capability registry and lock-free scanning from local AI tool configurations.
 * Exports/Usage: Imported by ./registry-service.ts, ./local-importer.ts, and ./index.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import type { McpServerSpec } from '@multiagent/agent-bridge/contracts';

export type CapabilitySourceId = 'self' | 'claude' | 'agents' | 'alma' | 'cc-switch';

export interface SelfOwnedSkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly relativePath: string;
  readonly filePath: string;
  readonly contentSha256: string;
  readonly updatedAt: string;
}

export interface SelfOwnedSkillDetail extends SelfOwnedSkillSummary {
  readonly content: string;
}

export interface SelfOwnedMcpServerEntry {
  readonly id: string;
  readonly spec: McpServerSpec;
  readonly enabled: boolean;
  readonly description?: string;
  readonly source: CapabilitySourceId;
  readonly updatedAt: string;
}

export interface SelfOwnedMcpConfig {
  readonly version: 1;
  readonly servers: Readonly<Record<string, SelfOwnedMcpServerEntry>>;
}

export interface LocalCapabilityCandidate {
  readonly kind: 'skill' | 'mcp';
  readonly id: string;
  readonly source: Exclude<CapabilitySourceId, 'self'>;
  readonly sourcePath: string;
  readonly name: string;
  readonly description?: string;
  readonly contentSha256?: string;
  readonly skillDir?: string;
  readonly mcpSpec?: McpServerSpec;
  readonly alreadyOwned: boolean;
  readonly conflict: boolean;
}

export interface CapabilityProbePaths {
  readonly claudeSkillsDir?: string;
  readonly agentsSkillsDir?: string;
  readonly almaSkillsDir?: string;
  readonly almaMcpJsonPath?: string;
  readonly claudeSettingsJsonPath?: string;
  readonly ccSwitchDbPath?: string;
}

export interface ImportCapabilitiesInput {
  readonly skillIds?: readonly string[];
  readonly mcpIds?: readonly string[];
  readonly overwrite?: boolean;
  readonly candidates?: ReadonlyArray<{
    readonly kind: 'skill' | 'mcp';
    readonly id: string;
    readonly source?: Exclude<CapabilitySourceId, 'self'>;
  }>;
}

export interface SkippedCapabilityItem {
  readonly kind: 'skill' | 'mcp';
  readonly id: string;
  readonly reason: string;
}

export interface ImportCapabilitiesResult {
  readonly importedSkills: readonly SelfOwnedSkillSummary[];
  readonly importedMcpServers: readonly string[];
  readonly skipped: readonly SkippedCapabilityItem[];
}
