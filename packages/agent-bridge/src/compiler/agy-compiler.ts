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
import { compileByteZeroSystemPrompt } from './compute-lease.ts';
import { loadPartnerSourceBundle, resolvePartnerRuntimeSnapshot } from './loader.ts';
import { resolvePartnerHarnessModel } from './model-resolver.ts';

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
const FLASH_TIER_RE = /(?:^|[^a-z0-9])(hydrogen|flash|sonnet|neon|fable)(?:$|[^a-z0-9])/;
const PRO_TIER_RE = /(?:^|[^a-z0-9])(carbon|opus|pro)(?:$|[^a-z0-9])/;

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

function replaceFrontmatterModelTier(
  markdown: string,
  desiredTier: ModelTier,
): { next: string; previous?: ModelTier } | null {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!fmMatch) return null;
  const previous = parseFrontmatterModelTier(fmMatch[1]);
  if (previous === desiredTier) return { next: markdown, previous };
  const modelLine = `model: ${quoteYamlString(desiredTier)}`;
  const nextFm = /^model:\s*.+$/m.test(fmMatch[1])
    ? fmMatch[1].replace(/^model:\s*.+$/m, modelLine)
    : `${fmMatch[1]}\n${modelLine}`;
  return { next: `---\n${nextFm}\n---${fmMatch[2]}${markdown.slice(fmMatch[0].length)}`, previous };
}

export async function syncAgyAgentFilesModelTier(
  filePaths: readonly string[],
  desiredTier: ModelTier,
): Promise<{ changed: boolean; previousTier?: ModelTier }> {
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
    const updated = replaceFrontmatterModelTier(content, desiredTier);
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

function buildAgyFrontmatter(
  manifest: PartnerManifest,
  snapshot: PartnerRuntimeSnapshot,
  defaultPassiveModels?: PassiveModelsConfig | null,
): AgyAgentFrontmatter {
  return {
    name: manifest.id,
    description: manifest.description,
    mainAgent: manifest.mainAgent,
    subagent: manifest.subagent,
    model: resolveAgyPassiveModel(manifest, defaultPassiveModels),
    inheritCustomizations: false,
    tools: snapshot.allowedNativeTools,
    skills: [],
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

async function writeRuntimeAgyProjection(
  runtimeAgyDir: string | undefined,
  partnerId: string,
  compiledMarkdown: string,
): Promise<string[] | undefined> {
  const trimmed = runtimeAgyDir?.trim();
  if (!trimmed) {
    return undefined;
  }
  const resolvedDir = path.resolve(trimmed);
  const agentPath = path.join(resolvedDir, '.agents', 'agents', `${partnerId}.md`);
  await fs.mkdir(path.dirname(agentPath), { recursive: true });
  await fs.writeFile(agentPath, compiledMarkdown, 'utf8');
  return [resolvedDir];
}

async function compileAgyPartnerFiles(
  bundle: PartnerSourceBundle,
  snapshot: PartnerRuntimeSnapshot,
  compiledRootDir: string,
  defaultPassiveModels?: PassiveModelsConfig | null,
): Promise<{
  compiledFilePath: string;
  compiledSkillsDir: string;
  compiledMarkdown: string;
  byteZeroPrompt: string;
}> {
  await fs.mkdir(compiledRootDir, { recursive: true });
  const compiledSkillsDir = path.join(compiledRootDir, 'skills', bundle.manifest.id);
  await syncCompiledSkills(compiledSkillsDir, snapshot);

  const byteZeroPrompt = await compileByteZeroSystemPrompt({
    soulMarkdown: bundle.soulMarkdown,
    resolvedSkills: snapshot.resolvedSkills,
    harness: 'agy',
    allowedNativeTools: snapshot.allowedNativeTools,
  });
  const frontmatter = buildAgyFrontmatter(bundle.manifest, snapshot, defaultPassiveModels);
  const compiledMarkdown = renderAgyMarkdown(frontmatter, byteZeroPrompt);
  const compiledFilePath = path.join(compiledRootDir, `${bundle.manifest.id}.md`);
  await fs.writeFile(compiledFilePath, compiledMarkdown, 'utf8');

  return { compiledFilePath, compiledSkillsDir, compiledMarkdown, byteZeroPrompt };
}

export class AgyPartnerCompiler implements PartnerCompiler {
  readonly harness: HarnessId = 'agy';

  async compile(options: CompilePartnerOptions): Promise<CompiledPartnerArtifact> {
    const bundle = await loadPartnerSourceBundle(options.partnerDir);
    const snapshot = await resolvePartnerRuntimeSnapshot({
      bundle,
      harness: this.harness,
      sharedSkillsRootDir: options.sharedSkillsRootDir,
      sharedMcpPool: options.sharedMcpPool,
    });

    const workspaceRoot = path.resolve(options.workspaceRoot);
    const compiledRootDir = path.resolve(
      options.compiledRootDir ?? path.join(workspaceRoot, '.bridge', 'compiled-partners'),
    );
    const files = await compileAgyPartnerFiles(
      bundle,
      snapshot,
      compiledRootDir,
      options.defaultPassiveModels,
    );
    const agentsRegistryPath = await registerCompiledMount(options, workspaceRoot, compiledRootDir);
    const addDirs = await writeRuntimeAgyProjection(
      options.runtimeAgyDir,
      bundle.manifest.id,
      files.compiledMarkdown,
    );

    const harnessModel = resolvePartnerHarnessModel(bundle.manifest, 'agy');
    return {
      partnerId: bundle.manifest.id,
      harness: this.harness,
      ...(harnessModel ? { harnessModel } : {}),
      manifest: bundle.manifest,
      compiledFilePath: files.compiledFilePath,
      compiledSkillsDir: files.compiledSkillsDir,
      ...(agentsRegistryPath ? { agentsRegistryPath } : {}),
      ...(addDirs ? { addDirs } : {}),
      subagentSpec: buildSubagentDispatchSpec(
        bundle.manifest,
        files.byteZeroPrompt,
        snapshot,
        options.defaultPassiveModels,
      ),
      snapshot,
    };
  }
}
