/** Purpose: Compute engine-specific epoch limits from physical model capacity.
 * Context: All lease, pre-turn and settlement decisions share these pure rules.
 * Usage: resolveEpochRolloverPolicy with optional runtime and provider observations. */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { ContextRollover } from '../contracts-settings.ts';

export const IDLE_ROLLOVER_MIN_CONTEXT_TOKENS = 40_000;
export type ClaudeRolloverProfile = ContextRollover['claudeProfile'];
export interface EpochRolloverInput {
  harness: HarnessId;
  modelId?: string;
  reportedContextWindow?: number;
  providerMaxContextTokens?: number | string;
  rolloverProfile?: ClaudeRolloverProfile;
  idleRolloverMinTokens?: number;
}

const profiles = {
  compact: [150_000, 200_000], balanced: [300_000, 400_000], extended: [380_000, 500_000],
  agyClaude: [260_000, 350_000],
} as const;

export function positiveWindow(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const match = /^(\d+)\s*([km]?)$/i.exec(value.trim());
  if (!match) return undefined;
  const scale = { k: 1_000, m: 1_000_000 }[match[2]!.toLowerCase()] ?? 1;
  return positiveWindow(Number(match[1]) * scale);
}

function knownClaudeWindow(id: string): number {
  if (/\[1m\]/.test(id)) return 1_000_000;
  if (/^(?:claude-)?(?:opus-4-(?:[789]|\d{2,})\b|(?:opus|sonnet)-5|fable|haiku-5-5\b)/.test(id)) return 1_000_000;
  return 200_000;
}

function knownWindow(harness: HarnessId, id: string): number {
  if (/\[200k\]/.test(id)) return 200_000;
  if (harness === 'agy') {
    return /^(?:gemini-(?:2\.5-|3-|4-|helium|pro-orchestrator)|claude-(?:opus|sonnet)-5-5\b)/.test(id) ? 1_000_000 : 200_000;
  }
  if (/^gpt-6\.3-astra\b/.test(id)) return 1_000_000;
  if (/^gpt-6\.(?:2-sol|1-(?:sol|terra))\b/.test(id)) return 500_000;
  if (/^gpt-(?:6\.2-astra|6-(?:astra|sol|luna)|5\.6-luna)\b/.test(id)) return 272_000;
  return knownClaudeWindow(id);
}

function targets(input: EpochRolloverInput, id: string) {
  if (input.harness === 'agy') return id.startsWith('claude-') ? profiles.agyClaude : profiles.balanced;
  return profiles[input.rolloverProfile ?? 'balanced'];
}

export function resolveEpochRolloverPolicy(input: EpochRolloverInput) {
  const id = input.modelId?.trim().toLowerCase().split('/').pop() ?? '';
  const modelWindow = positiveWindow(input.reportedContextWindow) ?? positiveWindow(input.providerMaxContextTokens)
    ?? knownWindow(input.harness, id);
  const [soft, hard] = targets(input, id);
  const hardRolloverTokens = Math.min(hard, Math.floor(modelWindow * 0.78));
  // Keep the explicit 380K extended target unless the physical window reduces the hard cap.
  const softPrewarmTokens = hardRolloverTokens === hard ? soft : Math.min(soft, Math.floor(hardRolloverTokens * 0.75));
  return { modelWindow, softPrewarmTokens, hardRolloverTokens,
    idleRolloverMinTokens: input.idleRolloverMinTokens ?? IDLE_ROLLOVER_MIN_CONTEXT_TOKENS };
}

export function effectiveEpochTokens(epochTokens: number | undefined, cursorTokens = 0): number {
  return epochTokens === 0 ? 0 : Math.max(epochTokens ?? 0, cursorTokens);
}
