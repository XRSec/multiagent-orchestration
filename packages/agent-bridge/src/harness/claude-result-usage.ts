/** Purpose: Extract the primary Claude model window from stream-json results.
 * Context: Preserve the latest assistant usage instead of accumulating result totals.
 * Usage: resolveClaudeResultUsage at successful turn settlement. */
import type { TurnUsageMetrics } from '../contracts.ts';
import { asRecord, extractClaudeTurnUsage, readString } from './claude-session-helpers.ts';

function isWindow(size: unknown): size is number {
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0;
}

function pickWindow(modelUsage: unknown, primary?: string): number | undefined {
  let canonical: number | undefined;
  let largest = 0;
  for (const [id, raw] of Object.entries(asRecord(modelUsage) ?? {})) {
    const model = asRecord(raw);
    const size = model?.contextWindow;
    if (!isWindow(size)) continue;
    if (id === primary) return size;
    if (primary && model?.canonicalModel === primary) canonical = size;
    largest = Math.max(largest, size);
  }
  return canonical ?? (largest || undefined);
}

export function resolveClaudeResultUsage(
  frame: Record<string, unknown>, latest?: TurnUsageMetrics, primary?: string, args: readonly string[] = [],
): TurnUsageMetrics | undefined {
  const index = args.indexOf('--model');
  const model = readString(frame.model) ?? readString(frame.canonicalModel) ?? primary ?? (index < 0 ? undefined : args[index + 1]);
  const contextWindow = pickWindow(frame.modelUsage, model);
  const usage = latest ?? extractClaudeTurnUsage(frame);
  return contextWindow ? { ...usage, contextWindow } : usage;
}
