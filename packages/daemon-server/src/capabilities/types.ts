/**
 * Purpose: Type definitions for MBot's self-owned capability pool (.mbot/skills and .mbot/mcp.json) and local importer.
 * Context: Supports Phase 7 Module B capability registry and lock-free scanning from local AI tool configurations.
 * Exports/Usage: Imported by ./registry-service.ts, ./local-importer.ts, and ./index.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import type { McpServerSpec } from '@multiagent/agent-bridge/contracts';

export type CapabilitySourceId = 'self' | 'antigravity' | 'claude' | 'agents' | 'alma' | 'cc-switch';

export type SkillPoolKind = 'global' | 'bot';

export interface SelfOwnedSkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly relativePath: string;
  readonly filePath: string;
  readonly contentSha256: string;
  readonly updatedAt: string;
  readonly pool?: SkillPoolKind;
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
  readonly pool?: SkillPoolKind;
  readonly partnerId?: string;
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

export type DiscoveredPluginSource = 'antigravity' | 'claude-code' | 'agents';
export type PluginImportStatus = 'not_imported' | 'partial' | 'imported';

export interface DiscoveredPluginSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly sourceDir: string;
  readonly alreadyImported: boolean;
}

export interface DiscoveredPluginMcpServer {
  readonly name: string;
  readonly type: 'stdio' | 'http' | 'sse';
  readonly urlOrCommand: string;
  readonly alreadyImported: boolean;
}

export interface DiscoveredPluginSummary {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string;
  readonly source: DiscoveredPluginSource;
  readonly version?: string;
  readonly description: string;
  readonly enabledInHost: boolean;
  readonly installPath: string;
  readonly skills: readonly DiscoveredPluginSkill[];
  readonly mcpServers: readonly DiscoveredPluginMcpServer[];
  readonly rules: readonly string[];
  readonly hooks: readonly string[];
  readonly importStatus: PluginImportStatus;
}

export interface DiscoveredPluginsSnapshot {
  readonly plugins: readonly DiscoveredPluginSummary[];
  readonly scannedAt: string;
}

export interface ImportPluginInput {
  readonly pluginId: string;
  readonly source: DiscoveredPluginSource;
  readonly includeSkills?: boolean;
  readonly includeMcp?: boolean;
  readonly skillIds?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly overwrite?: boolean;
  readonly grantToPartnerIds?: readonly string[];
}

export interface ImportPluginResult {
  readonly pluginId: string;
  readonly source: DiscoveredPluginSource;
  readonly importedSkills: readonly string[];
  readonly importedMcpServers: readonly string[];
  readonly skippedSkills: readonly string[];
  readonly skippedMcpServers: readonly string[];
  readonly grantedPartnerIds: readonly string[];
}

export interface PluginDiscoveryRoots {
  readonly agyPluginsDir?: string;
  readonly agentsPluginsDir?: string;
  readonly claudeInstalledPluginsPath?: string;
  readonly claudeSettingsPath?: string;
  readonly enableCliFallback?: boolean;
}
