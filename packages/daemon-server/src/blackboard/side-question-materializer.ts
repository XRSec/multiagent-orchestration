/**
 * Purpose: Materializes isolated zero-tool (`side_question`) or read-only (`side_question_ro`) AGY agent files and /btw open requests.
 * Context: Enforces strict zero-write, zero-MCP isolation in SideQuestionService across AGY and Claude Code harnesses.
 * Exports/Usage: Export materializeSideQuestionAgent, prepareSideQuestionOpenRequest, read-only tool allowlists, and SideQuestionOpenRequest.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../engines/model-harness-router.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createDefaultBuiltInArtifact, filterAgyToolsForModel, inferAgyModelTierFromModelId } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact, HarnessId, ModelTier, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
import type { EngineService } from '../engines/engine-service.ts';
import { resolveAgyRuntimeIsolation } from '../engines/model-harness-router.ts';
import type { ResolvedManagedHarnessModel } from '../orchestrator/managed-harness-helpers.ts';

const SIDE_QUESTION_DESCRIPTION = 'Read-only zero-tool /btw side-question assistant.';
const SIDE_QUESTION_READONLY_DESCRIPTION = 'Strict read-only /btw side-question assistant (zero write/MCP permissions).';

export const SIDE_QUESTION_AGY_READONLY_TOOLS = [
  'read_file',
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_web',
  'read_url_content',
] as const;

export const SIDE_QUESTION_CLAUDE_READONLY_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'WebSearch',
  'WebFetch',
] as const;

export function resolveSideQuestionReadOnlyTools(harness: HarnessId): readonly string[] {
  if (harness === 'agy') return SIDE_QUESTION_AGY_READONLY_TOOLS;
  if (harness === 'claude-code') return SIDE_QUESTION_CLAUDE_READONLY_TOOLS;
  return [];
}

export type SideQuestionOpenRequest = OpenPartnerSessionRequest & {
  readonly nativeTools: readonly string[];
  readonly mcpServers: Readonly<Record<string, unknown>>;
};

export interface MaterializeSideQuestionInput {
  readonly stateDir: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly enableReadOnlyTools?: boolean;
}

export interface MaterializeSideQuestionResult { readonly addDir: string; readonly compiledFilePath: string; readonly modelTier: string }

export interface PrepareSideQuestionOpenRequestInput {
  readonly daemonSessionId: string; readonly conversationId: string; readonly cwd: string;
  readonly stateDir: string; readonly systemPrompt: string;
  readonly resolved: ResolvedManagedHarnessModel; readonly engineService?: EngineService;
  readonly enableReadOnlyTools?: boolean;
}

function renderYamlTools(tools: readonly string[]): string[] {
  if (tools.length === 0) return ['tools: []'];
  return ['tools:', ...tools.map((tool) => `  - ${JSON.stringify(tool)}`)];
}

function renderSideQuestionMarkdown(
  agentName: string,
  description: string,
  modelTier: string,
  tools: readonly string[],
  systemPrompt: string,
): string {
  const frontmatter = [
    '---',
    `name: ${JSON.stringify(agentName)}`,
    `description: ${JSON.stringify(description)}`,
    'mainAgent: true',
    'subagent: true',
    `model: ${JSON.stringify(modelTier)}`,
    'inheritCustomizations: false',
    ...renderYamlTools(tools),
    'skills: []',
    'mcpServers: []',
    '---',
  ].join('\n');
  const body = systemPrompt.trim();
  return body ? `${frontmatter}\n\n${body}\n` : `${frontmatter}\n`;
}

function writeFileIfChangedAtomic(filePath: string, content: string): void {
  if (fs.existsSync(filePath)) {
    try { if (fs.readFileSync(filePath, 'utf8') === content) return; } catch { /* rewrite */ }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function materializeSideQuestionAgent(input: MaterializeSideQuestionInput): MaterializeSideQuestionResult {
  const readOnly = input.enableReadOnlyTools === true;
  const agentName = readOnly ? 'side_question_ro' : 'side_question';
  const description = readOnly ? SIDE_QUESTION_READONLY_DESCRIPTION : SIDE_QUESTION_DESCRIPTION;
  const tools = readOnly ? filterAgyToolsForModel(SIDE_QUESTION_AGY_READONLY_TOOLS, input.model) : [];
  const addDir = path.join(input.stateDir, 'runtime', 'agy-side-question');
  const compiledFilePath = path.join(addDir, '.agents', 'agents', `${agentName}.md`);
  const modelTier = inferAgyModelTierFromModelId(input.model) ?? 'flash_lite';
  writeFileIfChangedAtomic(compiledFilePath, renderSideQuestionMarkdown(agentName, description, modelTier, tools, input.systemPrompt));
  return { addDir, compiledFilePath, modelTier };
}

function buildSideQuestionArtifact(
  harness: ResolvedManagedHarnessModel['harness'],
  model: string,
  systemPrompt: string,
  enableReadOnlyTools: boolean,
): CompiledPartnerArtifact {
  const partnerId = enableReadOnlyTools ? 'side_question_ro' : 'side_question';
  const allowedNativeTools = enableReadOnlyTools ? [...resolveSideQuestionReadOnlyTools(harness)] : [];
  const base = createDefaultBuiltInArtifact({
    partnerId,
    harness,
    harnessModel: model,
    useDefaultAgent: false,
  });
  return {
    ...base,
    useDefaultAgent: false,
    subagentSpec: { ...base.subagentSpec, systemPrompt, enableWriteTools: false, enableMcpTools: false },
    snapshot: { ...base.snapshot, allowedNativeTools, resolvedMcpServers: [] },
  };
}

function resolveSideQuestionAgyLaunch(
  input: PrepareSideQuestionOpenRequestInput,
  baseArtifact: CompiledPartnerArtifact,
) {
  const materialized = materializeSideQuestionAgent({
    stateDir: input.stateDir,
    model: input.resolved.resolvedModel,
    systemPrompt: input.systemPrompt,
    enableReadOnlyTools: input.enableReadOnlyTools === true,
  });
  const isolation = resolveAgyRuntimeIsolation({
    harness: 'agy',
    providerId: input.resolved.providerId,
    effectiveModel: input.resolved.resolvedModel,
    engineService: input.engineService,
  });
  const artifact: CompiledPartnerArtifact = {
    ...baseArtifact,
    compiledFilePath: materialized.compiledFilePath,
    addDirs: [materialized.addDir],
    subagentSpec: { ...baseArtifact.subagentSpec, model: materialized.modelTier as ModelTier },
  };
  return {
    artifact,
    extraEnv: isolation.extraEnv ?? input.resolved.extraEnv,
    geminiDir: isolation.geminiDir ?? input.resolved.geminiDir,
    appDataDir: isolation.appDataDir ?? input.resolved.appDataDir,
    agyAccountId: isolation.agyAccountId ?? input.resolved.agyAccountId,
  };
}

export function prepareSideQuestionOpenRequest(
  input: PrepareSideQuestionOpenRequestInput,
): { readonly request: SideQuestionOpenRequest; readonly agyAccountId?: string } {
  const enableReadOnlyTools = input.enableReadOnlyTools === true;
  const baseArtifact = buildSideQuestionArtifact(
    input.resolved.harness,
    input.resolved.resolvedModel,
    input.systemPrompt,
    enableReadOnlyTools,
  );
  const agy = input.resolved.harness === 'agy' ? resolveSideQuestionAgyLaunch(input, baseArtifact) : undefined;
  const extraEnv = agy ? agy.extraEnv : input.resolved.extraEnv;
  const request: SideQuestionOpenRequest = {
    daemonSessionId: input.daemonSessionId,
    sessionId: input.daemonSessionId,
    artifact: agy?.artifact ?? baseArtifact,
    cwd: input.cwd,
    sessionRole: 'ephemeral',
    sessionMode: 'custom-partner',
    useDefaultAgent: false,
    nativeTools: [...baseArtifact.snapshot.allowedNativeTools],
    mcpServers: {},
    effortLevel: 'low',
    permissionPolicy: 'auto-allow',
    permissionMode: 'bypass',
    modelOverride: input.resolved.resolvedModel,
    sessionName: `[BTW] ${input.conversationId.slice(0, 12)}`,
    ...(input.resolved.binaryPathOverride ? { binaryPathOverride: input.resolved.binaryPathOverride } : {}),
    ...(extraEnv ? { extraEnv } : {}),
    ...(agy?.geminiDir ? { geminiDir: agy.geminiDir } : {}),
    ...(agy?.appDataDir ? { appDataDir: agy.appDataDir } : {}),
  };
  return { request, agyAccountId: agy?.agyAccountId };
}
