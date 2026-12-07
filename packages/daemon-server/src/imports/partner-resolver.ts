/**
 * Purpose: Resolves imported session agent slugs into partner seed descriptors from global ~/.gemini/config/agents.
 * Context: Matches custom --agent definitions (e.g. lead-orchestrator.md) or binds built-in default (MBot).
 * Exports/Usage: Export parseAgentMarkdownFrontmatter and resolvePartnerFromAgent from './partner-resolver.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ./types.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import {
  resolveImportSourceRoots,
  type ImportSourceRoots,
  type ResolvedPartnerSeed,
} from './types.ts';

interface ParsedAgentMarkdown {
  readonly name?: string;
  readonly description?: string;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly body: string;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlListField(lines: readonly string[], startIndex: number): { values: string[]; nextIndex: number } {
  const values: string[] = [];
  let idx = startIndex;
  while (idx < lines.length) {
    const match = /^\s*-\s+(.+?)\s*$/.exec(lines[idx]);
    if (!match) break;
    values.push(stripQuotes(match[1]));
    idx += 1;
  }
  return { values, nextIndex: idx - 1 };
}

export function parseAgentMarkdownFrontmatter(rawMarkdown: string): ParsedAgentMarkdown {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(rawMarkdown);
  if (!fmMatch) {
    return { tools: [], skills: [], body: rawMarkdown.trim() };
  }
  const lines = fmMatch[1].split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;
  let tools: string[] = [];
  let skills: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (key === 'name' && val) name = stripQuotes(val);
    else if (key === 'description' && val) description = stripQuotes(val);
    else if ((key === 'tools' || key === 'skills') && !val) {
      const list = parseYamlListField(lines, i + 1);
      if (key === 'tools') tools = list.values;
      else skills = list.values;
      i = list.nextIndex;
    }
  }
  return { name, description, tools, skills, body: fmMatch[2].trim() };
}

function sanitizeAgentFileSlug(rawSlug: string): string {
  return path.basename(rawSlug.trim()).replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^[-_]+/, '');
}

function normalizePartnerIdFromSlug(fileSlug: string): string {
  return fileSlug.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[-_]+/, '').slice(0, 63);
}

function resolveAgentMarkdownPath(agentsDir: string, fileSlug: string): string | undefined {
  const exactPath = path.join(agentsDir, `${fileSlug}.md`);
  if (fs.existsSync(exactPath)) return exactPath;
  if (!fs.existsSync(agentsDir)) return undefined;
  const targetLower = `${fileSlug.toLowerCase()}.md`;
  for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.toLowerCase() === targetLower) {
      return path.join(agentsDir, entry.name);
    }
  }
  return undefined;
}

function buildDefaultAgentSeed(_harness: HarnessId, model: string | null): ResolvedPartnerSeed {
  return {
    partnerId: 'default',
    name: 'MBot',
    description: 'Built-in default MBot partner.',
    soulMarkdown: '',
    tools: [],
    skills: [],
    modelOverride: model,
    hasGlobalAgentFile: false,
    useDefaultAgent: true,
  };
}

function buildCustomAgentSeed(
  fileSlug: string,
  partnerId: string,
  model: string | null,
  roots?: ImportSourceRoots,
): ResolvedPartnerSeed {
  const resolvedRoots = resolveImportSourceRoots(roots);
  const agentPath = resolveAgentMarkdownPath(resolvedRoots.geminiAgentsDir, fileSlug);
  if (!agentPath) {
    return {
      partnerId,
      name: fileSlug,
      description: `Imported custom agent ${fileSlug}`,
      soulMarkdown: '',
      tools: [],
      skills: [],
      modelOverride: model,
      hasGlobalAgentFile: false,
      useDefaultAgent: false,
    };
  }
  const parsed = parseAgentMarkdownFrontmatter(fs.readFileSync(agentPath, 'utf8'));
  return {
    partnerId,
    name: parsed.name || fileSlug,
    description: parsed.description || `Imported global agent ${fileSlug}`,
    soulMarkdown: parsed.body,
    tools: parsed.tools,
    skills: parsed.skills,
    modelOverride: model,
    hasGlobalAgentFile: true,
    useDefaultAgent: false,
  };
}

export function resolvePartnerFromAgent(input: {
  detectedAgent: string | null;
  model: string | null;
  harness: HarnessId;
  roots?: ImportSourceRoots;
}): ResolvedPartnerSeed {
  const fileSlug = input.detectedAgent?.trim() ? sanitizeAgentFileSlug(input.detectedAgent) : '';
  const partnerId = fileSlug ? normalizePartnerIdFromSlug(fileSlug) : '';
  if (!fileSlug || !partnerId) {
    return buildDefaultAgentSeed(input.harness, input.model);
  }
  return buildCustomAgentSeed(fileSlug, partnerId, input.model, input.roots);
}
