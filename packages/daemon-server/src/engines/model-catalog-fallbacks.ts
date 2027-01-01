/**
 * Purpose: Static fallback Antigravity (AGY) model catalog entries and default modes.
 * Context: Used when `agy acp` has not been probed yet or fails, keeping model-catalog.ts compact.
 * Exports/Usage: Export DEFAULT_AGY_MODES and FALLBACK_AGY_MODELS for ./model-catalog.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import type { CatalogModelEntry } from '../contracts.ts';

export const DEFAULT_AGY_MODES = ['default', 'accept-edits', 'auto', 'plan'] as const;

export const FALLBACK_AGY_MODELS: readonly CatalogModelEntry[] = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'gemini-helium', name: 'Gemini Helium', engine: 'agy', isOrchestrator: false, effortLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', engine: 'agy', isOrchestrator: true, effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', engine: 'agy', isOrchestrator: true, effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high', supportsUltracode: false, available: false },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', engine: 'agy', isOrchestrator: true, effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high', supportsUltracode: false, available: false },
];
