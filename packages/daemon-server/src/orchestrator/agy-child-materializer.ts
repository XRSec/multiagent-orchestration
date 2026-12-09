/**
 * Purpose: Materializes temporary AGY `.agents/agents/<id>.md` definitions for Broker-managed `agy` child harnesses.
 * Context: AGY ACP requires an on-disk agent Markdown file via `--add-dir` + `--agent <id>`; Claude Code uses CLI `--system-prompt`.
 * Exports/Usage: Export maybeMaterializeAgyChildArtifact and releaseRunCleanup from './agy-child-materializer.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, node:fs, node:os, node:path), @multiagent/agent-bridge.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterAgyToolsForModel, inferAgyModelTierFromModelId } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact, SessionAgentMode } from '@multiagent/agent-bridge/contracts';

export interface MaterializeAgyChildInput {
  readonly runId: string;
  readonly artifact: CompiledPartnerArtifact;
  readonly sessionMode: SessionAgentMode;
  readonly useDefaultAgent: boolean;
  readonly resolvedModel: string;
  readonly cleanupRegistry: Map<string, () => void>;
}

function renderYamlStringArray(key: string, items: readonly string[]): string[] {
  if (items.length === 0) return [`${key}: []`];
  return [`${key}:`, ...items.map((item) => `  - ${JSON.stringify(item)}`)];
}

function renderAgyMcpServers(artifact: CompiledPartnerArtifact): string[] {
  const servers = artifact.snapshot.resolvedMcpServers;
  if (servers.length === 0) return ['mcpServers: []'];
  return ['mcpServers:', ...servers.map((server) => `  - name: ${JSON.stringify(server.name)}`)];
}

function renderAgyChildMarkdown(artifact: CompiledPartnerArtifact, resolvedModel: string): string {
  const tier = inferAgyModelTierFromModelId(resolvedModel) ?? 'flash';
  const description = artifact.subagentSpec.description?.trim() || `Managed AGY child agent (${artifact.partnerId})`;
  const frontmatter = [
    '---',
    `name: ${JSON.stringify(artifact.partnerId)}`,
    `description: ${JSON.stringify(description)}`,
    'mainAgent: true',
    'subagent: true',
    `model: ${JSON.stringify(tier)}`,
    'inheritCustomizations: false',
    ...renderYamlStringArray('tools', filterAgyToolsForModel(artifact.snapshot.allowedNativeTools, resolvedModel)),
    'skills: []',
    ...renderAgyMcpServers(artifact),
    '---',
  ].join('\n');
  const body = artifact.subagentSpec.systemPrompt.trim();
  return body ? `${frontmatter}\n\n${body}\n` : `${frontmatter}\n`;
}

export function maybeMaterializeAgyChildArtifact(input: MaterializeAgyChildInput): CompiledPartnerArtifact {
  if (input.artifact.harness !== 'agy' || input.useDefaultAgent || input.sessionMode === 'main-agent') {
    return input.artifact;
  }
  if (input.artifact.compiledFilePath && fs.existsSync(input.artifact.compiledFilePath)) {
    return input.artifact;
  }
  const safeId = input.artifact.partnerId.replace(/[^a-zA-Z0-9_.-]/g, '_') || 'worker';
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mbot-agy-child-${input.runId.slice(0, 8)}-`));
  const agentsDir = path.join(tempRoot, '.agents', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  const compiledFilePath = path.join(agentsDir, `${safeId}.md`);
  fs.writeFileSync(compiledFilePath, renderAgyChildMarkdown(input.artifact, input.resolvedModel), 'utf8');

  const prevCleanup = input.cleanupRegistry.get(input.runId);
  input.cleanupRegistry.set(input.runId, () => {
    prevCleanup?.();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore best-effort temp cleanup failure.
    }
  });

  const existingAddDirs = input.artifact.addDirs ?? [];
  const addDirs = existingAddDirs.includes(tempRoot) ? existingAddDirs : [...existingAddDirs, tempRoot];
  return {
    ...input.artifact,
    compiledFilePath,
    addDirs,
  };
}

export function releaseRunCleanup(registry: Map<string, () => void>, runId: string): void {
  const fn = registry.get(runId);
  if (!fn) return;
  registry.delete(runId);
  try {
    fn();
  } catch {
    // Isolate cleanup failures.
  }
}
