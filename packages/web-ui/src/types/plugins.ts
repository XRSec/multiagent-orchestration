/**
 * Purpose: Frozen Web UI contracts for Track T68 local host plugin discovery and import into MBot's isolated pool.
 * Context: Mirrors @multiagent/daemon-server /api/capabilities/plugins and /api/capabilities/plugins/import payloads.
 * Exports/Usage: Re-exported via './index.ts' for pluginsClient.ts and CapabilitiesPluginsSection.tsx.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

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
