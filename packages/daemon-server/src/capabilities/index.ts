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
