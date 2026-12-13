/**
 * Purpose: Materializes pure zero-tool AGY `side_question` agent files and prepares isolated /btw session open requests.
 * Context: Fixes AGY timeout/launch isolation in SideQuestionService by mirroring agy-distiller-materializer.ts patterns.
 * Exports/Usage: Export materializeSideQuestionAgent, prepareSideQuestionOpenRequest, and SideQuestionOpenRequest.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../engines/model-harness-router.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createDefaultBuiltInArtifact, inferAgyModelTierFromModelId } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact, ModelTier, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
import type { EngineService } from '../engines/engine-service.ts';
import { resolveAgyRuntimeIsolation } from '../engines/model-harness-router.ts';
import type { ResolvedManagedHarnessModel } from '../orchestrator/managed-harness-helpers.ts';

const SIDE_QUESTION_DESCRIPTION = 'Read-only zero-tool /btw side-question assistant.';

export type SideQuestionOpenRequest = OpenPartnerSessionRequest & {
  readonly nativeTools: readonly string[];
  readonly mcpServers: Readonly<Record<string, unknown>>;
};

export interface MaterializeSideQuestionInput { readonly stateDir: string; readonly model: string; readonly systemPrompt: string }
export interface MaterializeSideQuestionResult { readonly addDir: string; readonly compiledFilePath: string; readonly modelTier: string }

export interface PrepareSideQuestionOpenRequestInput {
  readonly daemonSessionId: string; readonly conversationId: string; readonly cwd: string;
  readonly stateDir: string; readonly systemPrompt: string;
  readonly resolved: ResolvedManagedHarnessModel; readonly engineService?: EngineService;
}

function renderSideQuestionMarkdown(modelTier: string, systemPrompt: string): string {
  const frontmatter = [
    '---',
    'name: "side_question"',
    `description: ${JSON.stringify(SIDE_QUESTION_DESCRIPTION)}`,
    'mainAgent: true',
    'subagent: true',
    `model: ${JSON.stringify(modelTier)}`,
    'inheritCustomizations: false',
    'tools: []',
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
  const addDir = path.join(input.stateDir, 'runtime', 'agy-side-question');
  const compiledFilePath = path.join(addDir, '.agents', 'agents', 'side_question.md');
  const modelTier = inferAgyModelTierFromModelId(input.model) ?? 'flash_lite';
  writeFileIfChangedAtomic(compiledFilePath, renderSideQuestionMarkdown(modelTier, input.systemPrompt));
  return { addDir, compiledFilePath, modelTier };
}

function buildZeroToolArtifact(
  harness: ResolvedManagedHarnessModel['harness'],
  model: string,
  systemPrompt: string,
): CompiledPartnerArtifact {
  const base = createDefaultBuiltInArtifact({
    partnerId: 'side_question',
    harness,
    harnessModel: model,
    useDefaultAgent: false,
  });
  return {
    ...base,
    useDefaultAgent: false,
    subagentSpec: { ...base.subagentSpec, systemPrompt, enableWriteTools: false, enableMcpTools: false },
    snapshot: { ...base.snapshot, allowedNativeTools: [], resolvedMcpServers: [] },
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
  const baseArtifact = buildZeroToolArtifact(input.resolved.harness, input.resolved.resolvedModel, input.systemPrompt);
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
    nativeTools: [],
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
