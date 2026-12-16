/**
 * Purpose: Pure helper utilities for Antigravity transcript path lookup, model scanning, and text extraction.
 * Context: Keeps antigravity-transcript.ts concise and modular within file-length limits.
 * Exports/Usage: Import transcript path, subagent descriptor, and step text helpers from './antigravity-transcript-helpers.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./tool-normalize.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { truncateToolOutput } from './tool-normalize.ts';

export interface RawTranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  readonly status?: string;
  created_at?: string;
  content?: string;
  model?: string;
  thinking?: string;
  readonly error?: unknown;
  tool_calls?: Array<{ name?: string; args?: unknown }>;
}

export interface SubagentDescriptorInfo {
  conversationId: string;
  typeName?: string;
  role?: string;
}

export function resolveAntigravityTranscriptPath(rootDir: string, externalId: string): string | undefined {
  const logsDir = path.join(rootDir, 'brain', externalId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  if (fs.existsSync(fullPath)) return fullPath;
  const fallbackPath = path.join(logsDir, 'transcript.jsonl');
  return fs.existsSync(fallbackPath) ? fallbackPath : undefined;
}

export function loadSubagentDescriptors(
  rootDir: string,
  externalId: string,
): Map<string, SubagentDescriptorInfo> {
  const map = new Map<string, SubagentDescriptorInfo>();
  const dir = path.join(rootDir, 'brain', externalId, '.system_generated', 'subagents');
  if (!fs.existsSync(dir)) return map;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8')) as {
        conversationId?: string;
        subagentDescriptor?: { typeName?: string; role?: string };
      };
      if (raw.conversationId) {
        map.set(raw.conversationId, {
          conversationId: raw.conversationId,
          typeName: raw.subagentDescriptor?.typeName,
          role: raw.subagentDescriptor?.role,
        });
      }
    } catch {
      // Ignore malformed subagent metadata files.
    }
  }
  return map;
}

export function hasExitPlanModeToolCall(step: RawTranscriptStep): boolean {
  if (!Array.isArray(step.tool_calls)) return false;
  return step.tool_calls.some((tc) => tc?.name === 'exit_plan_mode');
}

export function scanTranscriptModel(transcriptPath: string): {
  launchModel: string | null;
  latestModel: string | null;
  stepCount: number;
} {
  const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');
  let firstModel: string | null = null;
  let launchModel: string | null = null;
  let latestModel: string | null = null;
  let inPlanExecution = false;
  let stepCount = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    stepCount += 1;
    try {
      const step = JSON.parse(line) as RawTranscriptStep;
      if (step.type === 'USER_INPUT') {
        inPlanExecution = false;
        continue;
      }
      if (step.type === 'PLANNER_RESPONSE') {
        const model = typeof step.model === 'string' && step.model.trim() ? step.model.trim() : null;
        if (model) {
          if (!firstModel) firstModel = model;
          latestModel = model;
          if (!inPlanExecution) launchModel = model;
        }
        if (hasExitPlanModeToolCall(step)) inPlanExecution = true;
      }
    } catch {
      // Skip partial or malformed trailing JSONL line.
    }
  }
  return { launchModel: launchModel ?? firstModel, latestModel: latestModel ?? firstModel, stepCount };
}

export function extractCleanUserText(rawContent: string): string {
  const withoutMeta = rawContent.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(withoutMeta);
  if (reqMatch && reqMatch[1].trim().length > 0) {
    return reqMatch[1].trim();
  }
  return withoutMeta || rawContent.trim();
}

export function parseGenericOutput(rawContent: string): {
  startedAt?: string;
  completedAt?: string;
  body: string;
} {
  let remaining = rawContent;
  let startedAt: string | undefined;
  let completedAt: string | undefined;
  const headerRe = /^(Created At|Completed At):\s*([^\r\n]+)\r?\n/;
  for (let i = 0; i < 6; i += 1) {
    const match = headerRe.exec(remaining);
    if (!match) break;
    const val = match[2].trim();
    if (match[1] === 'Created At' && !startedAt) startedAt = val;
    if (match[1] === 'Completed At') completedAt = val;
    remaining = remaining.slice(match[0].length);
  }
  return { startedAt, completedAt, body: remaining.trim() };
}

export function extractSubagentMessage(rawContent: string): { senderId: string; summary: string } | undefined {
  const match = /\[Message\][^\n]*?\bsender=([a-z0-9_-]{4,})\b[^\n]*?\bcontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i.exec(
    rawContent,
  );
  if (!match) return undefined;
  const cleaned = match[2].trim();
  if (!cleaned) return undefined;
  return { senderId: match[1].trim(), summary: truncateToolOutput(cleaned, 1_500) };
}

export function computeDurationMs(startedAt?: string, completedAt?: string): number | undefined {
  if (!startedAt || !completedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
  return Math.max(0, end - start);
}
