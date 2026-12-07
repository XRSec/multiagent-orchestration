/**
 * Purpose: Phase 6 consolidated 2-source session-import contracts ('antigravity' | 'claude') with variant metadata.
 * Context: Converges top-level sources to Antigravity and Claude while preserving backwards-compatible input aliases and variantLabel badges.
 * Exports/Usage: Re-exported from './index.ts'; import types directly from './imports.ts' or './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import type { ConversationRecord, HarnessId } from './index.ts';

export const IMPORT_SOURCES = ['antigravity', 'claude'] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];
export type ImportSourceInput = ImportSource | 'antigravity-cli' | 'claude-code';

export const IMPORT_SOURCE_CATEGORIES = ['antigravity', 'claude', 'other'] as const;
export type ImportSourceCategory = (typeof IMPORT_SOURCE_CATEGORIES)[number];

export interface ImportCandidateSummary {
  readonly source: ImportSourceInput;
  readonly externalId: string;
  readonly title: string;
  readonly cwd: string;
  readonly detectedAgent: string | null;
  readonly model: string | null;
  readonly variantLabel?: string;
  readonly appDataDir?: string;
  readonly stepCount: number;
  readonly updatedAt: string;
  readonly alreadyImported: boolean;
  readonly importedConversationId?: string;
}

export interface ImportSessionCandidate {
  key: string;
  source: string;
  sourceCategory: ImportSourceCategory;
  sourceLabel: string;
  variantLabel?: string;
  appDataDir?: string;
  externalId: string;
  title: string;
  cwd: string;
  displayPath: string;
  groupKey: string;
  groupName: string;
  detectedAgent: string | null;
  useDefaultAgent: boolean;
  model: string | null;
  stepCount: number;
  updatedAt: string;
  alreadyImported: boolean;
  importedConversationId: string | null;
}

export interface ImportSourceBucket {
  id: string;
  label: string;
  count: number;
}

export interface ImportScanResult {
  candidates: ImportSessionCandidate[];
  sources: Array<{ id: string; label: string; count: number }>;
  scannedAt: string;
}

export interface ExecuteImportRequest {
  readonly source: ImportSourceInput;
  readonly externalId: string;
  readonly forceReimport?: boolean;
}

export interface SingleExecuteImportResult {
  readonly conversation: ConversationRecord;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly useDefaultAgent: boolean;
  readonly detectedAgent: string | null;
  readonly model: string | null;
  readonly importedMessageCount: number;
  readonly importedToolCallCount: number;
  readonly pendingImportHandoff: boolean;
}

export interface ExecuteImportInput {
  keys?: string[];
  externalIds?: string[];
  candidates?: Array<{ key: string; source: string; externalId: string }>;
  forceReimport?: boolean;
}

export interface ExecuteImportItemResult {
  key: string;
  externalId: string;
  conversationId: string | null;
  status: string;
  messageCount?: number;
  error?: string;
}

export interface ExecuteImportResult {
  importedConversationIds: string[];
  items: ExecuteImportItemResult[];
}

export interface PartnerSoulResponse {
  partnerId: string;
  content: string;
}
