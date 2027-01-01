/** Purpose: Normalize the writable partner manifest and public detail fields.
 * Context: Preserve explicit false flags and private grant defaults across edits.
 * Exports: buildManifestObject, buildPartnerManifestRecord and updatedPartnerFiles. */
import { isMbotControlAuthorized } from '@multiagent/agent-bridge';
import { PartnerManifestSchema, PartnerMcpConfigSchema, type PartnerSourceBundle, type PassiveModelsConfig } from '@multiagent/agent-bridge/contracts';
import type { PartnerDetailWithGrantsRecord, PartnerMcpServerDefinition, UpsertPartnerWithGrantsInput } from '../contracts.ts';
import { resolvePartnerEffectiveAvatar } from '../media/avatar-value.ts';

function normalizeHarnessModels(
  input: UpsertPartnerWithGrantsInput['harnessModels'],
): { agy?: string; 'claude-code'?: string } | undefined {
  if (!input) return undefined;
  const agy = input.agy?.trim() || undefined;
  const claudeCode = input['claude-code']?.trim() || undefined;
  if (!agy && !claudeCode) return undefined;
  return {
    ...(agy ? { agy } : {}),
    ...(claudeCode ? { 'claude-code': claudeCode } : {}),
  };
}

function normalizePassiveModels(
  input: UpsertPartnerWithGrantsInput['passiveModels'],
): PassiveModelsConfig | undefined {
  if (!input) return undefined;
  const agy = input.agy ?? undefined;
  const claudeCode = input['claude-code']?.trim() || undefined;
  if (!agy && !claudeCode) return undefined;
  return {
    ...(agy ? { agy } : {}),
    ...(claudeCode ? { 'claude-code': claudeCode } : {}),
  };
}

function modelFields(input: UpsertPartnerWithGrantsInput) {
  const harnessModels = normalizeHarnessModels(input.harnessModels);
  const passiveModels = normalizePassiveModels(input.passiveModels);
  const defaultModel = input.defaultModel?.trim();
  const fallbackModels = input.fallbackModels?.map((m) => m.trim()).filter(Boolean);
  return {
    ...(harnessModels ? { harnessModels } : {}),
    ...(passiveModels ? { passiveModels } : {}),
    ...(input.defaultHarness ? { defaultHarness: input.defaultHarness } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(input.defaultEffort ? { defaultEffort: input.defaultEffort } : {}),
    ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
    ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
    ...(fallbackModels?.length ? { fallbackModels } : {}),
    ...(input.defaultPermissionMode ? { defaultPermissionMode: input.defaultPermissionMode } : {}),
  };
}

function profileFields(input: UpsertPartnerWithGrantsInput) {
  return {
    ...(input.mbotControlEnabled !== undefined ? { mbotControlEnabled: input.mbotControlEnabled } : {}),
    ...(input.guideOnly !== undefined ? { guideOnly: input.guideOnly } : {}),
    ...(input.internalOnly !== undefined ? { internalOnly: input.internalOnly } : {}),
    ...(input.avatar ? { avatar: input.avatar } : {}),
    ...(input.avatarColor ? { avatarColor: input.avatarColor } : {}),
  };
}

function storedModelFields(manifest: PartnerSourceBundle['manifest']) {
  return {
    ...(manifest.harnessModels ? { harnessModels: manifest.harnessModels } : {}),
    ...(manifest.passiveModels ? { passiveModels: { ...manifest.passiveModels } } : {}),
    ...(manifest.defaultHarness ? { defaultHarness: manifest.defaultHarness } : {}),
    ...(manifest.defaultModel ? { defaultModel: manifest.defaultModel } : {}),
    ...(manifest.defaultEffort ? { defaultEffort: manifest.defaultEffort } : {}),
    ...(manifest.ultracode !== undefined ? { ultracode: manifest.ultracode } : {}),
    ...(manifest.fastMode !== undefined ? { fastMode: manifest.fastMode } : {}),
    ...(manifest.fallbackModels ? { fallbackModels: [...manifest.fallbackModels] } : {}),
    ...(manifest.defaultPermissionMode ? { defaultPermissionMode: manifest.defaultPermissionMode } : {}),
  };
}

export function buildManifestObject(
  id: string,
  input: UpsertPartnerWithGrantsInput,
  servers: Readonly<Record<string, PartnerMcpServerDefinition>>,
  skills: readonly string[],
  tags?: readonly string[],
  skillGrants?: UpsertPartnerWithGrantsInput['skillGrants'],
  delegatesTo?: readonly string[],
) {
  return PartnerManifestSchema.parse({
    id,
    name: input.name.trim(),
    description: input.description,
    modelTier: input.modelTier,
    ...modelFields(input),
    mainAgent: input.mainAgent ?? true,
    subagent: input.subagent ?? true,
    ...profileFields(input),
    inheritCustomizations: false,
    nativeTools: [...input.nativeTools],
    skillMode: 'allowlist',
    skills: [...skills],
    ...(skillGrants && Object.keys(skillGrants).length > 0 ? { skillGrants } : {}),
    ...(delegatesTo !== undefined ? { delegatesTo: [...delegatesTo] } : {}),
    mcpMode: 'allowlist',
    mcpServers: Object.keys(servers),
    ...(tags && tags.length > 0 ? { tags: [...tags] } : {}),
  });
}

export function buildPartnerManifestRecord(
  manifest: PartnerSourceBundle['manifest'],
): PartnerDetailWithGrantsRecord['manifest'] {
  const effectiveAvatar = resolvePartnerEffectiveAvatar(manifest.id, manifest.avatar);
  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    modelTier: manifest.modelTier,
    ...(effectiveAvatar ? { avatar: effectiveAvatar } : {}),
    ...(manifest.avatarColor ? { avatarColor: manifest.avatarColor } : {}),
    ...storedModelFields(manifest),
    mainAgent: manifest.mainAgent,
    subagent: manifest.subagent,
    mbotControlEnabled: isMbotControlAuthorized({
      partnerId: manifest.id,
      mbotControlEnabled: manifest.mbotControlEnabled,
    }),
    ...(manifest.guideOnly !== undefined ? { guideOnly: manifest.guideOnly } : {}),
    ...(manifest.internalOnly !== undefined ? { internalOnly: manifest.internalOnly } : {}),
    nativeTools: [...manifest.nativeTools],
    skills: [...manifest.skills],
    ...(manifest.skillGrants ? { skillGrants: { ...manifest.skillGrants } } : {}),
    ...(manifest.delegatesTo ? { delegatesTo: [...manifest.delegatesTo] } : {}),
    mcpServers: [...manifest.mcpServers],
    ...(manifest.tags ? { tags: [...manifest.tags] } : {}),
  };
}

function mergePartnerProfile(id: string, parsed: UpsertPartnerWithGrantsInput, existing: PartnerSourceBundle) {
  const nextControlEnabled = parsed.mbotControlEnabled ?? existing.manifest.mbotControlEnabled ?? (id === 'default' ? true : undefined);
  return {
    ...parsed, ...(nextControlEnabled !== undefined ? { mbotControlEnabled: nextControlEnabled } : {}),
    avatar: (parsed.avatar !== undefined ? parsed.avatar : existing.manifest.avatar) ?? null,
    avatarColor: (parsed.avatarColor !== undefined ? parsed.avatarColor : existing.manifest.avatarColor) ?? null,
  };
}

export function updatedPartnerFiles(id: string, parsed: UpsertPartnerWithGrantsInput, existing: PartnerSourceBundle) {
  const nextMcp = PartnerMcpConfigSchema.parse({ servers: parsed.mcpConfig?.servers ?? existing.mcpConfig.servers });
  const nextSkills = parsed.skills !== undefined ? parsed.skills : existing.manifest.skills;
  const nextTags = parsed.tags !== undefined ? parsed.tags : existing.manifest.tags;
  const nextSkillGrants = parsed.skillGrants !== undefined ? parsed.skillGrants : existing.manifest.skillGrants;
  const nextDelegatesTo = parsed.delegatesTo !== undefined ? parsed.delegatesTo : existing.manifest.delegatesTo;
  const effectiveInput = mergePartnerProfile(id, parsed, existing);
  const manifest = buildManifestObject(id, effectiveInput, nextMcp.servers, nextSkills, nextTags, nextSkillGrants, nextDelegatesTo);
  return { manifest, nextMcp };
}
