/**
 * Purpose: Pure AGY media budget cap, slash command detection, storage-full exit diagnosis, and Claude resilience helpers.
 * Context: Prevents AGY inline media bloat, avoids misclassifying absolute paths as slash commands, and cleans stale Claude MCP auth caches.
 * Exports/Usage: Export ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES, SLASH_COMMAND_PATTERN, isNativeSlashCommand, applyAntigravityInlineMediaCap, diagnoseAgyExitStorageFull, isClaudeStreamInterruptedError, clearClaudeMcpNeedsAuthCache.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS, node:crypto, node:fs, node:path) and ../contracts.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ImageAttachment } from '../contracts.ts';

export const ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES = 30 * 1024 * 1024;
export const SLASH_COMMAND_PATTERN = /^\/[^\s/]+(?:\s|$)/u;

const BYTES_PER_MIB = 1024 * 1024;
const AGY_STORAGE_FULL_PATTERN = /(?:no space left on device|database or disk is full)/i;
const AGY_STORAGE_FULL_MESSAGE =
  'Antigravity CLI exited because disk/storage is full (no space left on device).';
const AGY_INLINE_MEDIA_BUDGET_RE = /mediaresolve:\s*request\s+inline\s+media\s+budget\s+exceeded/i;
export const AGY_SESSION_POISONED_CODE = 'AGY_SESSION_POISONED';
const CLAUDE_STREAM_INTERRUPTED_API_RE =
  /\bAPI Error:\s*(?:Server error|Connection closed)\s+mid-response\b/i;
const CLAUDE_STREAM_INTERRUPTED_DIRECT_RE =
  /\b(?:Server error|Connection closed)\s+mid-response\./i;

export interface AntigravityInlineMediaCapResult {
  imageBlocks: Array<Record<string, unknown>>;
  overflowNotices: string[];
}

export interface AgyStorageFullDiagnosis {
  code: 'PROVIDER_STORAGE_FULL';
  message: string;
}

export function isNativeSlashCommand(text: string): boolean {
  return SLASH_COMMAND_PATTERN.test(text.trimStart());
}

export function estimateBase64DecodedBytes(dataBase64: string): number {
  const cleaned = dataBase64.replace(/\s+/g, '');
  if (cleaned.length === 0) return 0;
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

export function applyAntigravityInlineMediaCap(
  attachments: readonly ImageAttachment[],
  maxBytes = ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES,
): AntigravityInlineMediaCapResult {
  const imageBlocks: Array<Record<string, unknown>> = [];
  const overflowNotices: string[] = [];
  let used = 0;
  for (const attachment of attachments) {
    const bytes = estimateBase64DecodedBytes(attachment.dataBase64);
    if (used + bytes <= maxBytes) {
      used += bytes;
      imageBlocks.push({
        type: 'image',
        data: attachment.dataBase64,
        mimeType: attachment.mimeType,
      });
    } else {
      const label = attachment.name ?? attachment.mimeType;
      const sizeMiB = (bytes / BYTES_PER_MIB).toFixed(1);
      overflowNotices.push(
        `[Inline media omitted (Antigravity 30 MiB budget exceeded): ${label} (${sizeMiB} MiB)]`,
      );
    }
  }
  return { imageBlocks, overflowNotices };
}

export function diagnoseAgyExitStorageFull(
  stderrTail: string,
  code: number | null,
): AgyStorageFullDiagnosis | null {
  if (code === 0) return null;
  if (!stderrTail || !AGY_STORAGE_FULL_PATTERN.test(stderrTail)) return null;
  return {
    code: 'PROVIDER_STORAGE_FULL',
    message: AGY_STORAGE_FULL_MESSAGE,
  };
}

export function diagnoseAgyTransportErrorStorageFull(err: unknown): AgyStorageFullDiagnosis | null {
  if (!err) return null;
  const rec =
    typeof err === 'object'
      ? (err as { exitCode?: unknown; stderrTail?: unknown; message?: unknown })
      : undefined;
  const parts: string[] = [];
  if (typeof rec?.stderrTail === 'string' && rec.stderrTail) parts.push(rec.stderrTail);
  if (err instanceof Error && err.message) parts.push(err.message);
  else if (typeof rec?.message === 'string' && rec.message) parts.push(rec.message);
  else if (typeof err === 'string') parts.push(err);
  const combined = parts.join('\n');
  let exitCode: number | null = typeof rec?.exitCode === 'number' ? rec.exitCode : null;
  if (exitCode === null) {
    const match = /\bcode=(\d+)\b/.exec(combined);
    if (match?.[1]) exitCode = Number.parseInt(match[1], 10);
  }
  return diagnoseAgyExitStorageFull(combined, exitCode);
}

export function isAgyInlineMediaBudgetExceededError(errOrText: unknown): boolean {
  if (!errOrText) return false;
  if (typeof errOrText === 'string') return AGY_INLINE_MEDIA_BUDGET_RE.test(errOrText);
  if (errOrText instanceof Error) return AGY_INLINE_MEDIA_BUDGET_RE.test(errOrText.message);
  const rec = typeof errOrText === 'object' ? (errOrText as { message?: unknown }) : undefined;
  return typeof rec?.message === 'string' && AGY_INLINE_MEDIA_BUDGET_RE.test(rec.message);
}

export function isClaudeStreamInterruptedError(message: string): boolean {
  if (!message) return false;
  return (
    CLAUDE_STREAM_INTERRUPTED_API_RE.test(message) ||
    CLAUDE_STREAM_INTERRUPTED_DIRECT_RE.test(message)
  );
}

function deleteMatchingKeys(target: Record<string, unknown>, names: ReadonlySet<string>): boolean {
  let removed = false;
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(target, name)) {
      delete target[name];
      removed = true;
    }
  }
  return removed;
}

export function clearClaudeMcpNeedsAuthCache(
  claudeConfigDir: string,
  serverNames: readonly string[],
): boolean {
  const dir = claudeConfigDir.trim();
  if (!dir || serverNames.length === 0) return false;
  const targets = new Set(serverNames.map((name) => name.trim()).filter(Boolean));
  if (targets.size === 0) return false;
  const cachePath = path.join(dir, 'mcp-needs-auth-cache.json');
  let tmpPath: string | undefined;
  try {
    if (!fs.existsSync(cachePath)) return false;
    const raw: unknown = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const parsed = raw as Record<string, unknown>;
    let removed = deleteMatchingKeys(parsed, targets);
    if (parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)) {
      removed = deleteMatchingKeys(parsed.servers as Record<string, unknown>, targets) || removed;
    }
    if (!removed) return false;
    tmpPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, cachePath);
    return true;
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp file cleanup.
      }
    }
    return false;
  }
}
