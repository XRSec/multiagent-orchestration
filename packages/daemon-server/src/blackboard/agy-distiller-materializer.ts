/**
 * Purpose: Materializes pure custom AGY `companion_distiller` agent files and builds companion Broker open requests.
 * Context: Enables zero-tool AGY companion_distiller execution with inheritCustomizations=false and multi-account isolation.
 * Exports/Usage: Export materializeAgyDistillerAgent, prepareCompanionOpenRequest, and CompanionOpenRequest from './agy-distiller-materializer.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../engines/model-harness-router.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createDefaultBuiltInArtifact, inferAgyModelTierFromModelId } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact, ModelTier, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
import type { EngineService } from '../engines/engine-service.ts';
import { resolveAgyRuntimeIsolation } from '../engines/model-harness-router.ts';
import type { ResolvedManagedHarnessModel } from '../orchestrator/managed-harness-helpers.ts';

const DISTILLER_DESCRIPTION = 'Zero-tool companion distiller for MBot blackboard extraction.';

export type CompanionOpenRequest = OpenPartnerSessionRequest & {
  readonly nativeTools: readonly string[];
  readonly mcpServers: Readonly<Record<string, unknown>>;
};

export interface MaterializeAgyDistillerInput {
  readonly stateDir: string;
  readonly model: string;
  readonly systemPrompt: string;
}

export interface MaterializeAgyDistillerResult {
  readonly addDir: string;
  readonly compiledFilePath: string;
  readonly modelTier: string;
}

export interface PrepareCompanionOpenRequestInput {
  readonly daemonSessionId: string;
  readonly conversationId: string;
  readonly workspaceRoot: string;
  readonly stateDir: string;
  readonly systemPrompt: string;
  readonly promptHash: string;
  readonly resolved: ResolvedManagedHarnessModel;
  readonly engineService?: EngineService;
  readonly preferredAgyAccountId?: string;
  readonly resumeExternalSessionId?: string;
  readonly getConversationTitle?: (conversationId: string) => string | undefined;
}

function renderAgyDistillerMarkdown(modelTier: string, systemPrompt: string): string {
  const frontmatter = [
    '---',
    'name: "companion_distiller"',
    `description: ${JSON.stringify(DISTILLER_DESCRIPTION)}`,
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
    try {
      if (fs.readFileSync(filePath, 'utf8') === content) return;
    } catch {
      // Rewrite file on transient read failure.
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function materializeAgyDistillerAgent(input: MaterializeAgyDistillerInput): MaterializeAgyDistillerResult {
  const addDir = path.join(input.stateDir, 'runtime', 'agy-distiller');
  const compiledFilePath = path.join(addDir, '.agents', 'agents', 'companion_distiller.md');
  const modelTier = inferAgyModelTierFromModelId(input.model) ?? 'flash_lite';
  const markdown = renderAgyDistillerMarkdown(modelTier, input.systemPrompt);
  writeFileIfChangedAtomic(compiledFilePath, markdown);
  return { addDir, compiledFilePath, modelTier };
}

function buildZeroToolArtifact(input: PrepareCompanionOpenRequestInput, modelTierOverride?: ModelTier): CompiledPartnerArtifact {
  const base = createDefaultBuiltInArtifact({
    partnerId: 'companion_distiller',
    harness: input.resolved.harness,
    harnessModel: input.resolved.resolvedModel,
    snapshotSha: input.promptHash,
    useDefaultAgent: false,
  });
  return {
    ...base,
    useDefaultAgent: false,
    subagentSpec: {
      ...base.subagentSpec,
      ...(modelTierOverride ? { model: modelTierOverride } : {}),
      systemPrompt: input.systemPrompt,
      enableWriteTools: false,
      enableMcpTools: false,
    },
    snapshot: { ...base.snapshot, allowedNativeTools: [], resolvedMcpServers: [] },
  };
}

function resolveCompanionAgyLaunch(
  input: PrepareCompanionOpenRequestInput,
  baseArtifact: CompiledPartnerArtifact,
): {
  readonly artifact: CompiledPartnerArtifact;
  readonly extraEnv?: Record<string, string>;
  readonly geminiDir?: string;
  readonly appDataDir?: string;
  readonly agyAccountId?: string;
} {
  const materialized = materializeAgyDistillerAgent({
    stateDir: input.stateDir,
    model: input.resolved.resolvedModel,
    systemPrompt: input.systemPrompt,
  });
  const isolation = resolveAgyRuntimeIsolation({
    harness: 'agy',
    providerId: input.resolved.providerId,
    effectiveModel: input.resolved.resolvedModel,
    engineService: input.engineService,
    preferredAgyAccountId: input.preferredAgyAccountId,
  });
  const artifact: CompiledPartnerArtifact = {
    ...baseArtifact,
    compiledFilePath: materialized.compiledFilePath,
    addDirs: [materialized.addDir],
    subagentSpec: { ...baseArtifact.subagentSpec, model: materialized.modelTier as ModelTier },
  };
  return {
    artifact,
    extraEnv: isolation.extraEnv,
    geminiDir: isolation.geminiDir,
    appDataDir: isolation.appDataDir,
    agyAccountId: isolation.agyAccountId,
  };
}

export function prepareCompanionOpenRequest(
  input: PrepareCompanionOpenRequestInput,
): { readonly request: CompanionOpenRequest; readonly agyAccountId?: string } {
  const rawTitle = input.getConversationTitle?.(input.conversationId)?.trim();
  const sessionName = `[Distiller] ${rawTitle || input.conversationId.slice(0, 12)}`;
  const baseArtifact = buildZeroToolArtifact(input);
  const agy = input.resolved.harness === 'agy' ? resolveCompanionAgyLaunch(input, baseArtifact) : undefined;
  const extraEnv = agy ? agy.extraEnv : input.resolved.extraEnv;
  const request: CompanionOpenRequest = {
    daemonSessionId: input.daemonSessionId,
    sessionId: input.daemonSessionId,
    artifact: agy?.artifact ?? baseArtifact,
    cwd: input.workspaceRoot,
    sessionRole: 'companion_distiller',
    sessionMode: 'custom-partner',
    useDefaultAgent: false,
    nativeTools: [],
    mcpServers: {},
    effortLevel: 'medium',
    permissionPolicy: 'auto-allow',
    permissionMode: 'bypass',
    modelOverride: input.resolved.resolvedModel,
    sessionName,
    ...(input.resolved.binaryPathOverride ? { binaryPathOverride: input.resolved.binaryPathOverride } : {}),
    ...(extraEnv ? { extraEnv } : {}),
    ...(agy?.geminiDir ? { geminiDir: agy.geminiDir } : {}),
    ...(agy?.appDataDir ? { appDataDir: agy.appDataDir } : {}),
    ...(input.resumeExternalSessionId ? { resumeExternalSessionId: input.resumeExternalSessionId } : {}),
  };
  return { request, agyAccountId: agy?.agyAccountId };
}
