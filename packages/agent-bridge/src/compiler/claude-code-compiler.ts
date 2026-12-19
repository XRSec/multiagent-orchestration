/**
 * Purpose: Compile Folder-per-Partner bundles into Claude Code subagent Markdown and isolated skills.
 * Context: Secondary harness compiler sharing the same PartnerSourceBundle and allowlist snapshot resolver.
 * Exports/Usage: Export ClaudeCodePartnerCompiler implementing PartnerCompiler from ../contracts.ts.
 * Prerequisites: Node >= 22.18.0, ./loader.ts, ./agy-compiler.ts, and ../contracts.ts.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CompiledPartnerArtifact,
  CompilePartnerOptions,
  HarnessId,
  ModelTier,
  PartnerCompiler,
  PartnerManifest,
  PartnerRuntimeSnapshot,
  PartnerSourceBundle,
  PassiveModelsConfig,
} from '../contracts.ts';
import { buildSubagentDispatchSpec } from './agy-compiler.ts';
import {
  injectClaudeOrchestratorSubagents,
  type ClaudeRosterEntry,
} from './claude-orchestrator-roster.ts';
import {
  compilePartitionedSystemPrompt,
  type CompiledSystemPromptResult,
} from './compute-lease.ts';
import { loadPartnerSourceBundle, resolvePartnerRuntimeSnapshot } from './loader.ts';
import { resolvePartnerHarnessModel } from './model-resolver.ts';
import {
  finalizePromptForWire,
  PromptBuildGenerationCache,
  type PromptBuildGenCacheStats,
} from './prompt-cache-boundary.ts';
import {
  collectResolvedSkillEntries,
  syncClaudePluginSkillsDir,
  type MaterializeSkillEntry,
} from './skill-projection-helper.ts';

function quoteYamlString(value: string): string {
  return JSON.stringify(value);
}

function mapModelTierToClaude(tier: ModelTier): string {
  switch (tier) {
    case 'flash_lite':
      return 'haiku';
    case 'flash':
      return 'sonnet';
    case 'pro':
      return 'opus';
    case 'inherit':
      return 'inherit';
  }
}

function renderClaudeTools(tools: readonly string[]): string[] {
  if (tools.length === 0) {
    return ['tools: []'];
  }
  const lines = ['tools:'];
  for (const tool of tools) {
    lines.push(`  - ${quoteYamlString(tool)}`);
  }
  return lines;
}

function renderClaudeMarkdown(
  manifest: PartnerManifest,
  snapshot: PartnerRuntimeSnapshot,
  byteZeroPrompt: string,
): string {
  const model =
    resolvePartnerHarnessModel(manifest, 'claude-code') ??
    mapModelTierToClaude(manifest.modelTier);
  const lines: string[] = [
    '---',
    `name: ${quoteYamlString(manifest.id)}`,
    `description: ${quoteYamlString(manifest.description)}`,
    ...renderClaudeTools(snapshot.allowedNativeTools),
    'mcpServers:',
    `  - ${quoteYamlString('mbot-runtime')}`,
    `model: ${quoteYamlString(model)}`,
    '---',
    '',
  ];
  return `${lines.join('\n')}\n${byteZeroPrompt}`;
}

async function syncCompiledClaudeSkills(
  partnerPluginDir: string,
  compiledSkillsDir: string,
  manifest: PartnerManifest,
  snapshot: PartnerRuntimeSnapshot,
  resolvedEntries: readonly MaterializeSkillEntry[],
): Promise<string | undefined> {
  fsSync.rmSync(compiledSkillsDir, { recursive: true, force: true });
  await fs.mkdir(compiledSkillsDir, { recursive: true });
  for (const skill of snapshot.resolvedSkills) {
    const targetDir = path.join(compiledSkillsDir, skill.name);
    await fs.cp(skill.sourceDir, targetDir, { recursive: true, force: true });
  }
  return syncClaudePluginSkillsDir(partnerPluginDir, manifest, resolvedEntries);
}

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function resolveClaudeModel(
  manifest: PartnerManifest,
  defaultPassiveModels?: PassiveModelsConfig | null,
): string {
  const defaultPassive = nonEmptyTrimmed(defaultPassiveModels?.['claude-code']);
  return (
    nonEmptyTrimmed(manifest.passiveModels?.['claude-code']) ??
    (defaultPassive && defaultPassive.toLowerCase() !== 'inherit' ? defaultPassive : undefined) ??
    resolvePartnerHarnessModel(manifest, 'claude-code') ??
    mapModelTierToClaude(manifest.modelTier)
  );
}

async function writeClaudePromptFile(
  runtimeClaudeDir: string,
  partnerId: string,
  byteZeroPrompt: string,
): Promise<string | undefined> {
  const wirePrompt = finalizePromptForWire(byteZeroPrompt);
  const promptFilePath = path.join(runtimeClaudeDir, 'prompts', `${partnerId}.md`);
  if (wirePrompt.trim().length === 0) {
    fsSync.rmSync(promptFilePath, { force: true });
    return undefined;
  }
  await fs.mkdir(path.dirname(promptFilePath), { recursive: true });
  await fs.writeFile(promptFilePath, wirePrompt, 'utf8');
  return promptFilePath;
}

function selectRosterPeers(
  manifest: PartnerManifest,
  peerBundles: readonly PartnerSourceBundle[] | undefined,
): PartnerSourceBundle[] {
  if (!peerBundles || peerBundles.length === 0) {
    return [];
  }
  const allowlist = manifest.delegatesTo
    ? new Set(manifest.delegatesTo.map((id) => id.trim()).filter(Boolean))
    : undefined;
  return peerBundles.filter((peer) => {
    if (peer.manifest.id === manifest.id) {
      return false;
    }
    return allowlist ? allowlist.has(peer.manifest.id) : peer.manifest.subagent !== false;
  });
}

async function buildClaudeRosterFile(
  options: CompilePartnerOptions,
  manifest: PartnerManifest,
  snapshot: PartnerRuntimeSnapshot,
  runtimeClaudeDir: string,
  promptCache?: PromptBuildGenerationCache,
): Promise<{ agentsRosterFile?: string; rosterIds: string[] }> {
  const rosterFilePath = path.join(runtimeClaudeDir, 'rosters', `${manifest.id}.json`);
  const peers = selectRosterPeers(manifest, options.peerPartnerBundles);
  const roster: Record<string, ClaudeRosterEntry> = {};

  for (const peer of peers) {
    const peerSnapshot = await resolvePartnerRuntimeSnapshot({
      bundle: peer,
      harness: 'claude-code',
      sharedSkillsRootDir: options.sharedSkillsRootDir,
      externalSkills: options.externalSkills,
      sharedMcpPool: options.sharedMcpPool,
    });
    const peerPromptResult = await compilePartitionedSystemPrompt({
      soulMarkdown: peer.soulMarkdown,
      resolvedSkills: peerSnapshot.resolvedSkills,
      harness: 'claude-code',
      allowedNativeTools: peerSnapshot.allowedNativeTools,
      generationCache: promptCache,
    });
    roster[peer.manifest.id] = {
      description: peer.manifest.description,
      prompt: finalizePromptForWire(peerPromptResult.systemPrompt),
      tools: peerSnapshot.allowedNativeTools,
      model: resolveClaudeModel(peer.manifest, options.defaultPassiveModels),
      mcpServers: ['mbot-runtime'],
    };
  }

  injectClaudeOrchestratorSubagents(roster, manifest, snapshot, {
    defaultPassiveModels: options.defaultPassiveModels,
  });

  const rosterIds = Object.keys(roster);
  if (rosterIds.length === 0) {
    fsSync.rmSync(rosterFilePath, { force: true });
    return { rosterIds };
  }

  await fs.mkdir(path.dirname(rosterFilePath), { recursive: true });
  await fs.writeFile(rosterFilePath, `${JSON.stringify(roster, null, 2)}\n`, 'utf8');
  return { agentsRosterFile: rosterFilePath, rosterIds };
}

async function compileClaudePartnerFiles(
  bundle: PartnerSourceBundle,
  snapshot: PartnerRuntimeSnapshot,
  compiledRootDir: string,
  resolvedEntries: readonly MaterializeSkillEntry[],
  delegatesTo: readonly string[],
  promptCache?: PromptBuildGenerationCache,
): Promise<{
  compiledFilePath: string;
  compiledSkillsDir: string;
  compiledPluginDir?: string;
  byteZeroPrompt: string;
  promptMetadata: CompiledSystemPromptResult;
}> {
  const claudeAgentsDir = path.join(compiledRootDir, 'claude-agents');
  await fs.mkdir(claudeAgentsDir, { recursive: true });

  const partnerPluginDir = path.join(compiledRootDir, 'claude-plugins', bundle.manifest.id);
  const compiledSkillsDir = path.join(compiledRootDir, 'skills', bundle.manifest.id);
  const compiledPluginDir = await syncCompiledClaudeSkills(
    partnerPluginDir,
    compiledSkillsDir,
    bundle.manifest,
    snapshot,
    resolvedEntries,
  );

  const promptMetadata = await compilePartitionedSystemPrompt({
    soulMarkdown: bundle.soulMarkdown,
    resolvedSkills: snapshot.resolvedSkills,
    harness: 'claude-code',
    allowedNativeTools: snapshot.allowedNativeTools,
    delegatesTo,
    generationCache: promptCache,
  });
  const byteZeroPrompt = finalizePromptForWire(promptMetadata.systemPrompt);
  const compiledFilePath = path.join(claudeAgentsDir, `${bundle.manifest.id}.md`);
  const markdown = renderClaudeMarkdown(bundle.manifest, snapshot, byteZeroPrompt);
  await fs.writeFile(compiledFilePath, markdown, 'utf8');

  return { compiledFilePath, compiledSkillsDir, compiledPluginDir, byteZeroPrompt, promptMetadata };
}

export class ClaudeCodePartnerCompiler implements PartnerCompiler {
  readonly harness: HarnessId = 'claude-code';
  readonly #promptCache = new PromptBuildGenerationCache();
  readonly #lastPromptMetadata = new Map<string, CompiledSystemPromptResult>();

  getPromptCacheStats(): PromptBuildGenCacheStats {
    return this.#promptCache.stats;
  }

  getLastPromptMetadata(partnerId: string): CompiledSystemPromptResult | undefined {
    return this.#lastPromptMetadata.get(partnerId);
  }

  async compile(options: CompilePartnerOptions): Promise<CompiledPartnerArtifact> {
    const bundle = await loadPartnerSourceBundle(options.partnerDir);
    const snapshot = await resolvePartnerRuntimeSnapshot({
      bundle,
      harness: this.harness,
      sharedSkillsRootDir: options.sharedSkillsRootDir,
      externalSkills: options.externalSkills,
      sharedMcpPool: options.sharedMcpPool,
    });
    const resolvedEntries = collectResolvedSkillEntries(
      snapshot,
      new Map(Object.entries(bundle.privateSkillDirs)),
      options.sharedSkillsRootDir,
      options.externalSkills,
    );
    const compiledRootDir = path.resolve(
      options.compiledRootDir ?? path.join(path.resolve(options.workspaceRoot), '.bridge', 'compiled-partners'),
    );
    const runtimeClaudeDir = path.resolve(
      options.runtimeClaudeDir?.trim() || path.join(compiledRootDir, 'claude-runtime'),
    );
    const { agentsRosterFile, rosterIds } = await buildClaudeRosterFile(
      options, bundle.manifest, snapshot, runtimeClaudeDir, this.#promptCache,
    );
    const bindingDelegates = rosterIds;
    const files = await compileClaudePartnerFiles(
      bundle, snapshot, compiledRootDir, resolvedEntries, bindingDelegates, this.#promptCache,
    );
    this.#lastPromptMetadata.set(bundle.manifest.id, files.promptMetadata);
    const systemPromptFile = await writeClaudePromptFile(runtimeClaudeDir, bundle.manifest.id, files.byteZeroPrompt);
    const harnessModel = resolvePartnerHarnessModel(bundle.manifest, 'claude-code');
    return {
      partnerId: bundle.manifest.id,
      harness: this.harness,
      ...(harnessModel ? { harnessModel } : {}),
      manifest: bundle.manifest,
      compiledFilePath: files.compiledFilePath,
      compiledSkillsDir: files.compiledSkillsDir,
      ...(files.compiledPluginDir ? { compiledPluginDir: files.compiledPluginDir } : {}),
      ...(systemPromptFile ? { systemPromptFile } : {}),
      ...(agentsRosterFile ? { agentsRosterFile } : {}),
      subagentSpec: buildSubagentDispatchSpec(bundle.manifest, files.byteZeroPrompt, snapshot),
      snapshot,
    };
  }
}
