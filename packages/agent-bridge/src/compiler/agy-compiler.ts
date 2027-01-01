/**
 * Purpose: Compile Folder-per-Partner bundles into AGY 1.5.22 agent Markdown and agents.json mounts.
 * Context: Enforces full SOUL.md prompt substitution, YAML object mcpServers, and inheritCustomizations: false.
 * Exports/Usage: Export AgyPartnerCompiler implementing PartnerCompiler from ../contracts.ts.
 * Prerequisites: Node >= 22.18.0, ./loader.ts, and ../contracts.ts.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AgentsRegistryConfigSchema,
  type AgentsRegistryConfig,
  type AgyAgentFrontmatter,
  type CompiledPartnerArtifact,
  type CompilePartnerOptions,
  type HarnessId,
  type ModelTier,
  type PartnerCompiler,
  type PartnerManifest,
  type PartnerRuntimeSnapshot,
  type PartnerSourceBundle,
  type PassiveModelsConfig,
  type SubagentDispatchSpec,
} from '../contracts.ts';
import {
  pruneStaleRuntimeAgyAgents,
  resolvePartnerRuntimeAgyDir,
  writeRuntimeAgyProjection,
} from './agy-runtime-projection.ts';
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
  type MaterializeSkillEntry,
} from './skill-projection-helper.ts';

export { pruneStaleRuntimeAgyAgents, resolvePartnerRuntimeAgyDir };

const WRITE_OR_EXEC_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'run_command',
  'send_command_input',
  'Write',
  'Edit',
  'MultiEdit',
  'Bash',
  'NotebookEdit',
]);

function quoteYamlString(value: string): string {
  return JSON.stringify(value);
}

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function renderYamlStringArray(key: string, items: readonly string[]): string[] {
  if (items.length === 0) {
    return [`${key}: []`];
  }
  const lines = [`${key}:`];
  for (const item of items) {
    lines.push(`  - ${quoteYamlString(item)}`);
  }
  return lines;
}

function renderAgyMcpServers(servers: AgyAgentFrontmatter['mcpServers']): string[] {
  if (servers.length === 0) {
    return ['mcpServers: []'];
  }
  const lines = ['mcpServers:'];
  for (const server of servers) {
    lines.push(`  - name: ${quoteYamlString(server.name)}`);
  }
  return lines;
}

const FLASH_LITE_TIER_RE = /(?:^|[^a-z0-9])(flash[-_]?lite|haiku|mini)(?:$|[^a-z0-9])/;
const FLASH_TIER_RE = /(?:^|[^a-z0-9])(hydrogen|helium|flash|sonnet|neon|fable)(?:$|[^a-z0-9])/;
const PRO_TIER_RE = /(?:^|[^a-z0-9])(carbon|opus|pro)(?:$|[^a-z0-9])/;
const AGY_PLAN_EXECUTE_ONLY_TOOLS = new Set(['enter_plan_mode', 'exit_plan_mode']);

export function isAgyPlanExecuteModel(modelId?: string | null): boolean {
  const trimmed = modelId?.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (lower === 'inherit' || lower.startsWith('route:')) return true;
  return lower.includes('orchestrator');
}

export function filterAgyToolsForModel(
  tools: readonly string[],
  modelId?: string | null,
): string[] {
  if (isAgyPlanExecuteModel(modelId)) return [...tools];
  return tools.filter((tool) => !AGY_PLAN_EXECUTE_ONLY_TOOLS.has(tool));
}

export function inferAgyModelTierFromModelId(modelId?: string | null): ModelTier | null {
  const trimmed = modelId?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('route:')) return null;
  if (lower === 'inherit') return 'inherit';
  if (FLASH_LITE_TIER_RE.test(lower)) return 'flash_lite';
  if (FLASH_TIER_RE.test(lower)) return 'flash';
  if (PRO_TIER_RE.test(lower)) return 'pro';
  return null;
}

function parseFrontmatterModelTier(frontmatter: string): ModelTier | undefined {
  const match = frontmatter.match(/^model:\s*(.+)$/m);
  if (!match) return undefined;
  const raw = match[1].trim();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'string') return parsed as ModelTier;
  } catch {
    // Fallback to unquoted YAML value
  }
  return raw.replace(/^["']|["']$/g, '') as ModelTier;
}

function replaceFrontmatterTools(frontmatter: string, tools: readonly string[]): string {
  const rendered = renderYamlStringArray('tools', tools).join('\n');
  const toolsBlockRe = /^tools:(?:\s*\[\]|(?:\r?\n[ \t]+- .*)*)/m;
  return toolsBlockRe.test(frontmatter)
    ? frontmatter.replace(toolsBlockRe, rendered)
    : `${frontmatter}\n${rendered}`;
}

function replaceFrontmatterModelAndTools(
  markdown: string,
  desiredTier: ModelTier,
  desiredTools?: readonly string[],
): { next: string; previous?: ModelTier } | null {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!fmMatch) return null;
  const previous = parseFrontmatterModelTier(fmMatch[1]);
  let nextFm = fmMatch[1];
  if (previous !== desiredTier) {
    const modelLine = `model: ${quoteYamlString(desiredTier)}`;
    nextFm = /^model:\s*.+$/m.test(nextFm)
      ? nextFm.replace(/^model:\s*.+$/m, modelLine)
      : `${nextFm}\n${modelLine}`;
  }
  if (desiredTools !== undefined) nextFm = replaceFrontmatterTools(nextFm, desiredTools);
  if (nextFm === fmMatch[1]) return { next: markdown, previous };
  return { next: `---\n${nextFm}\n---${fmMatch[2]}${markdown.slice(fmMatch[0].length)}`, previous };
}

export interface SyncAgyAgentFilesOptions {
  readonly allowedTools?: readonly string[];
  readonly modelId?: string | null;
}

export async function syncAgyAgentFilesModelTier(
  filePaths: readonly string[],
  desiredTier: ModelTier,
  options?: SyncAgyAgentFilesOptions,
): Promise<{ changed: boolean; previousTier?: ModelTier }> {
  const desiredTools = options?.allowedTools
    ? filterAgyToolsForModel(options.allowedTools, options.modelId)
    : undefined;
  const seen = new Set<string>();
  let changed = false;
  let previousTier: ModelTier | undefined;
  for (const rawPath of filePaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    let content: string;
    try {
      content = await fs.readFile(resolved, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const updated = replaceFrontmatterModelAndTools(content, desiredTier, desiredTools);
    if (!updated) continue;
    previousTier ??= updated.previous;
    if (updated.next !== content) {
      await fs.writeFile(resolved, updated.next, 'utf8');
      changed = true;
    }
  }
  return { changed, ...(previousTier !== undefined ? { previousTier } : {}) };
}

function resolveAgyPassiveModel(
  manifest: PartnerManifest,
  defaultPassiveModels?: PassiveModelsConfig | null,
): ModelTier {
  if (manifest.passiveModels?.agy != null) return manifest.passiveModels.agy;
  if (defaultPassiveModels?.agy != null && defaultPassiveModels.agy !== 'inherit') {
    return defaultPassiveModels.agy;
  }
  if (manifest.modelTier && manifest.modelTier !== 'inherit') return manifest.modelTier;
  const inferred = inferAgyModelTierFromModelId(manifest.defaultModel);
  if (inferred) return inferred;
  return defaultPassiveModels?.agy ?? manifest.modelTier ?? 'inherit';
}

export function resolveAgyDelegatedAgents(manifest: PartnerManifest): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawId of manifest.delegatesTo ?? []) {
    const id = rawId.trim();
    if (!id || id === manifest.id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function buildAgyFrontmatter(
  manifest: PartnerManifest,
  snapshot: PartnerRuntimeSnapshot,
  resolvedSkillIds: readonly string[],
  defaultPassiveModels?: PassiveModelsConfig | null,
  harnessModel?: string,
): AgyAgentFrontmatter {
  const agents = resolveAgyDelegatedAgents(manifest);
  return {
    name: manifest.id,
    description: manifest.description,
    mainAgent: manifest.mainAgent,
    subagent: manifest.subagent,
    model: resolveAgyPassiveModel(manifest, defaultPassiveModels),
    inheritCustomizations: false,
    tools: filterAgyToolsForModel(snapshot.allowedNativeTools, harnessModel),
    ...(agents.length > 0 ? { agents } : {}),
    skills: [...resolvedSkillIds],
    mcpServers: [{ name: 'mbot-runtime' }],
  };
}

function renderAgyMarkdown(
  frontmatter: AgyAgentFrontmatter,
  soulMarkdown: string,
): string {
  const lines: string[] = [
    '---',
    `name: ${quoteYamlString(frontmatter.name)}`,
    `description: ${quoteYamlString(frontmatter.description)}`,
    `mainAgent: ${frontmatter.mainAgent ? 'true' : 'false'}`,
    `subagent: ${frontmatter.subagent ? 'true' : 'false'}`,
  ];

  if (frontmatter.model !== undefined) {
    lines.push(`model: ${quoteYamlString(frontmatter.model)}`);
  }

  lines.push('inheritCustomizations: false');
  lines.push(...renderYamlStringArray('tools', frontmatter.tools));
  if (frontmatter.agents && frontmatter.agents.length > 0) {
    lines.push(...renderYamlStringArray('agents', frontmatter.agents));
  }
  lines.push(...renderYamlStringArray('skills', frontmatter.skills));
  lines.push(...renderAgyMcpServers(frontmatter.mcpServers));
  lines.push('---', '');

  return `${lines.join('\n')}\n${soulMarkdown}`;
}

export function buildSubagentDispatchSpec(
  manifest: PartnerManifest,
  soulMarkdown: string,
  snapshot: PartnerRuntimeSnapshot,
  defaultPassiveModels?: PassiveModelsConfig | null,
): SubagentDispatchSpec {
  const enableWriteTools = snapshot.allowedNativeTools.some((tool) =>
    WRITE_OR_EXEC_TOOLS.has(tool),
  );
  return {
    typeName: manifest.id,
    description: manifest.description,
    systemPrompt: soulMarkdown,
    model: resolveAgyPassiveModel(manifest, defaultPassiveModels),
    enableWriteTools,
    enableMcpTools: snapshot.resolvedMcpServers.length > 0,
  };
}

async function syncCompiledSkills(
  compiledSkillsDir: string,
  snapshot: PartnerRuntimeSnapshot,
): Promise<void> {
  fsSync.rmSync(compiledSkillsDir, { recursive: true, force: true });
  await fs.mkdir(compiledSkillsDir, { recursive: true });
  for (const skill of snapshot.resolvedSkills) {
    const targetDir = path.join(compiledSkillsDir, skill.name);
    await fs.cp(skill.sourceDir, targetDir, { recursive: true, force: true });
  }
}

async function readAgentsRegistry(registryPath: string): Promise<AgentsRegistryConfig> {
  try {
    const raw = await fs.readFile(registryPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return AgentsRegistryConfigSchema.parse(parsed);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { entries: [] };
    }
    throw error;
  }
}

async function upsertAgentsRegistry(
  registryPath: string,
  entryPath: string,
): Promise<void> {
  const existing = await readAgentsRegistry(registryPath);
  const hasEntry = existing.entries.some((item) => item.path === entryPath);
  const nextConfig: AgentsRegistryConfig = hasEntry
    ? existing
    : {
        ...existing,
        entries: [...existing.entries, { path: entryPath }],
      };

  await fs.mkdir(path.dirname(registryPath), { recursive: true });
  await fs.writeFile(registryPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
}

async function registerCompiledMount(
  options: CompilePartnerOptions,
  workspaceRoot: string,
  compiledRootDir: string,
): Promise<string | undefined> {
  const mode = options.registerAgentsJson ?? 'workspace';
  if (mode === 'none') {
    return undefined;
  }
  if (mode === 'custom') {
    if (!options.customAgentsJsonPath) {
      throw new Error('registerAgentsJson="custom" requires customAgentsJsonPath.');
    }
    const registryPath = path.resolve(options.customAgentsJsonPath);
    await upsertAgentsRegistry(registryPath, toPosixPath(path.resolve(compiledRootDir)));
    return registryPath;
  }

  const registryPath = path.join(workspaceRoot, '.agents', 'agents.json');
  const relativePath = path.relative(workspaceRoot, compiledRootDir);
  const isOutsideWorkspace =
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath);
  const entryPath = isOutsideWorkspace
    ? toPosixPath(path.resolve(compiledRootDir))
    : toPosixPath(relativePath) || '.';
  await upsertAgentsRegistry(registryPath, entryPath);
  return registryPath;
}

function resolveAbsoluteSkillPaths(skillsRootDir: string, entries: readonly MaterializeSkillEntry[]): string[] {
  const resolvedRoot = path.resolve(skillsRootDir);
  return entries.map((entry) => toPosixPath(path.join(resolvedRoot, entry.id)));
}

async function compileAgyPartnerFiles(
  bundle: PartnerSourceBundle,
  snapshot: PartnerRuntimeSnapshot,
  compiledRootDir: string,
  resolvedEntries: readonly MaterializeSkillEntry[],
  defaultPassiveModels?: PassiveModelsConfig | null,
  harnessModel?: string,
  promptCache?: PromptBuildGenerationCache,
): Promise<{
  compiledFilePath: string;
  compiledSkillsDir: string;
  frontmatter: AgyAgentFrontmatter;
  compiledMarkdown: string;
  byteZeroPrompt: string;
  promptMetadata: CompiledSystemPromptResult;
}> {
  await fs.mkdir(compiledRootDir, { recursive: true });
  const compiledSkillsDir = path.join(compiledRootDir, 'skills', bundle.manifest.id);
  await syncCompiledSkills(compiledSkillsDir, snapshot);

  const promptMetadata = await compilePartitionedSystemPrompt({
    soulMarkdown: bundle.soulMarkdown,
    resolvedSkills: snapshot.resolvedSkills,
    harness: 'agy',
    allowedNativeTools: snapshot.allowedNativeTools,
    delegatesTo: resolveAgyDelegatedAgents(bundle.manifest),
    generationCache: promptCache,
  });
  const byteZeroPrompt = finalizePromptForWire(promptMetadata.systemPrompt);
  const compiledSkillPaths = resolveAbsoluteSkillPaths(compiledSkillsDir, resolvedEntries);
  const frontmatter = buildAgyFrontmatter(
    bundle.manifest, snapshot, compiledSkillPaths, defaultPassiveModels, harnessModel,
  );
  const compiledMarkdown = renderAgyMarkdown(frontmatter, byteZeroPrompt);
  const compiledFilePath = path.join(compiledRootDir, `${bundle.manifest.id}.md`);
  await fs.writeFile(compiledFilePath, compiledMarkdown, 'utf8');

  return { compiledFilePath, compiledSkillsDir, frontmatter, compiledMarkdown, byteZeroPrompt, promptMetadata };
}

export class AgyPartnerCompiler implements PartnerCompiler {
  readonly harness: HarnessId = 'agy';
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

    const workspaceRoot = path.resolve(options.workspaceRoot);
    const compiledRootDir = path.resolve(
      options.compiledRootDir ?? path.join(workspaceRoot, '.bridge', 'compiled-partners'),
    );
    const harnessModel = resolvePartnerHarnessModel(bundle.manifest, 'agy');
    const files = await compileAgyPartnerFiles(
      bundle, snapshot, compiledRootDir, resolvedEntries, options.defaultPassiveModels, harnessModel, this.#promptCache,
    );
    this.#lastPromptMetadata.set(bundle.manifest.id, files.promptMetadata);
    const agentsRegistryPath = await registerCompiledMount(options, workspaceRoot, compiledRootDir);
    const runtimeMarkdown = options.runtimeAgyDir?.trim()
      ? renderAgyMarkdown(
          {
            ...files.frontmatter,
            skills: resolveAbsoluteSkillPaths(
              path.join(resolvePartnerRuntimeAgyDir(options.runtimeAgyDir, bundle.manifest.id), '.agents', 'skills'),
              resolvedEntries,
            ),
          },
          files.byteZeroPrompt,
        )
      : files.compiledMarkdown;
    const addDirs = await writeRuntimeAgyProjection(
      options.runtimeAgyDir, bundle.manifest.id, runtimeMarkdown, resolvedEntries,
    );
    return {
      partnerId: bundle.manifest.id,
      harness: this.harness,
      ...(harnessModel ? { harnessModel } : {}),
      manifest: bundle.manifest,
      compiledFilePath: files.compiledFilePath,
      compiledSkillsDir: files.compiledSkillsDir,
      ...(agentsRegistryPath ? { agentsRegistryPath } : {}),
      ...(addDirs ? { addDirs } : {}),
      subagentSpec: buildSubagentDispatchSpec(bundle.manifest, files.byteZeroPrompt, snapshot, options.defaultPassiveModels),
      snapshot,
    };
  }
}
