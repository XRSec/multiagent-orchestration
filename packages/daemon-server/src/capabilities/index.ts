/**
 * Purpose: Barrel entrypoint for MBot self-owned capability pool and lock-free local importer.
 * Context: Re-exports CapabilityRegistryService, scanLocalCapabilities, importLocalCapabilities, and types.
 * Exports/Usage: Import capability services from './capabilities/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export * from './types.ts';
export {
  CapabilityRegistryService,
  assertSafeCapabilityId,
  computeContentSha256,
  parseSkillFrontmatter,
} from './registry-service.ts';
export { scanLocalCapabilities, importLocalCapabilities } from './local-importer.ts';
export {
  discoverMergedSkills,
  resolveRequestedSkillEntries,
  type DiscoveredSkillSource,
  type DiscoveredSkillSummary,
  type DiscoverMergedSkillsOptions,
} from './gemini-skill-discovery.ts';
export {
  importDiscoveredSkillEntry,
  importLocalCapabilitiesEntry,
  listDiscoveredSkillEntries,
  upsertCapabilitySkillEntry,
  type CapabilityDiscoveryContext,
  type ImportDiscoveredSkillParams,
  type ListDiscoveredSkillsQuery,
  type UpsertCapabilitySkillParams,
} from './capability-facade-helper.ts';
export {
  DEFAULT_BUNDLED_BOT_SKILLS_DIR,
  deleteBotPoolSkill,
  getBotPoolSkill,
  importDirToBotPool,
  listBotPoolSkills,
  migrateLegacyPartnerPrivateSkillsToBotPool,
  resolveBotSkillsDir,
  resolveEnabledPartnerSkillIds,
  seedBundledBotSkills,
  syncPartnerBotSkillSymlinks,
  upsertBotPoolSkill,
} from './bot-skill-pool.ts';
export {
  SKILL_ORIGIN_FILENAME,
  SKILL_UPDATE_COOLDOWN_MS,
  SKILL_UPDATE_STATE_FILENAME,
  checkImportedSkillUpdates,
  computeSkillDirSha256,
  readSkillOriginMetadata,
  syncImportedSkillUpdate,
  writeSkillOriginMetadata,
  type SkillOriginMetadata,
  type SkillSyncUpdateResult,
  type SkillUpdateEntry,
  type SkillUpdateStatus,
  type SkillUpdatesSnapshot,
} from './skill-update-checker.ts';
export {
  discoverPluginsWithSpecs,
  listDiscoveredPlugins,
  type DiscoveredPluginDetailed,
  type DiscoveredPluginMcpServer,
  type DiscoveredPluginMcpWithSpec,
  type DiscoveredPluginSkill,
  type DiscoveredPluginSource,
  type DiscoveredPluginSummary,
  type DiscoveredPluginsSnapshot,
  type ImportPluginInput,
  type ImportPluginResult,
  type PluginDiscoveryRoots,
  type PluginImportStatus,
} from './plugin-discovery.ts';
export {
  importDiscoveredPlugin,
  type PluginImportContext,
  type PluginImportRegistry,
} from './plugin-importer.ts';
