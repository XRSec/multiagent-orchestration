/**
 * Purpose: Defensive input-shape guards and schema-hint error enrichment for built-in codemode `tools.*` APIs.
 * Context: Prevents raw TypeError crashes on malformed inputs and appends exact signatures on parameter/validation failures.
 * Exports/Usage: Export attachSchemaHintToError, assertPlainObjectInput, guardReadonlyCliInput, guardBoardAffairsPatchInput, guardBoardDigestPatchInput, and guardCurationInput.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS) and ./tool-schemas.ts.
 */
import { CODEMODE_TOOL_SCHEMAS, CURATION_TOOL_SCHEMAS, type CodemodeToolSchemaEntry } from './tool-schemas.ts';

const FORBIDDEN_CODE_RE = /\[[A-Z0-9_]+_FORBIDDEN\]/;
const READONLY_SHAPE_RE =
  /must be an object|command must be a non-empty string|use "command"|split flags\/paths into "args"|args must be an array|Path-qualified command|cwd must be a string/i;

const TOOL_USAGE_HINTS: Readonly<Record<string, string>> = {
  board_read: 'Return shape for preset="affairs_only": { affairs: { inProgress, awaitingVerify, todo } }.',
  describe_tools: 'Return shape: { tools: [...], unknownNames? }.',
  run_readonly_cmd: 'Pass bare binary in "command" and split flags/paths into "args": [...].',
  manage_job:
    'Valid actions: "list" | "status" | "update_queued" | "steer" | "preempt" | "cancel" ("get" aliases to "status"); jobId accepts unique short prefixes.',
  reply_lead: 'jobId is optional for active worker jobs and accepts unique short prefixes.',
  curation_read_delta:
    'Optional { limit?: 1..500, offset?: >=0, maxBytes?: 4000..40000, includeMemories?: boolean }. Returns { evidence, memories?, budget, snapshotBound, lastEvidenceId, offset, nextOffset, total, hasMore, hasBacklog, remainingCount, truncatedCount }. Never skip past highWaterOffset.',
  curation_read_active_memory:
    'Takes no parameters (optional {}). Returns { scope: { mode, targetId }, memories, budget }.',
  curation_patch_group_digests:
    'ADD: {op:"ADD", scopeType?:"group", prefix?:"S", keyId?, content}; SUPERSEDE: {op:"SUPERSEDE", scopeType?:"group", targetKeyId, newKeyId?, content}; REVOKE: {op:"REVOKE", scopeType?:"group", targetKeyId}.',
  curation_patch_partner_memories:
    'UPSERT: {op:"UPSERT", tier:"dm"|"group_private", keyId, conversationId?, category?, content}; REVOKE: {op:"REVOKE", tier, keyId, conversationId?}.',
  curation_advance_watermark:
    'Optional { snapshotBound? }. Call only after reading all pages of the current micro-batch (highWaterOffset === total).',
};

function findSchemaEntry(toolName: string): CodemodeToolSchemaEntry | undefined {
  if (Object.hasOwn(CODEMODE_TOOL_SCHEMAS, toolName)) return CODEMODE_TOOL_SCHEMAS[toolName];
  if (Object.hasOwn(CURATION_TOOL_SCHEMAS, toolName)) return CURATION_TOOL_SCHEMAS[toolName];
  return undefined;
}

function shouldSkipSchemaHint(message: string): boolean {
  if (
    message.includes('[CODEMODE_TIMED_OUT]') ||
    message.includes('[REVISION_CONFLICT]') ||
    message.includes('[WORKFLOW_ALREADY_ACTIVE]') ||
    message.includes('[CURATION_BUDGET_EXCEEDED]') ||
    message.includes('Expected signature:')
  ) {
    return true;
  }
  if (FORBIDDEN_CODE_RE.test(message)) return true;
  if (message.includes('[READONLY_CLI_DENIED]') && !READONLY_SHAPE_RE.test(message)) return true;
  return false;
}

function toErrorWithMessage(err: unknown, nextMessage: string): Error {
  if (err instanceof Error) {
    try {
      err.message = nextMessage;
      return err;
    } catch {
      const wrapped = new Error(nextMessage, { cause: err });
      wrapped.name = err.name;
      return wrapped;
    }
  }
  return new Error(nextMessage);
}

function describeValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

interface ZodIssueLike {
  readonly path?: readonly (string | number)[];
  readonly message?: string;
}

function formatErrorBaseMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const issues = (err as { issues?: unknown }).issues;
  if (err.name === 'ZodError' && Array.isArray(issues) && issues.length > 0) {
    const formatted = (issues as readonly ZodIssueLike[])
      .slice(0, 4)
      .map((issue) => {
        const loc = Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join('.') : 'input';
        return `${loc}: ${issue.message ?? 'invalid value'}`;
      })
      .join('; ');
    return `Validation failed (${formatted})`;
  }
  return err.message;
}

export function attachSchemaHintToError(toolName: string, err: unknown): Error {
  const baseMessage = formatErrorBaseMessage(err);
  const entry = findSchemaEntry(toolName);
  if (!entry || shouldSkipSchemaHint(baseMessage)) {
    return err instanceof Error ? err : new Error(baseMessage);
  }
  const usageHint = Object.hasOwn(TOOL_USAGE_HINTS, toolName)
    ? `\nHint: ${TOOL_USAGE_HINTS[toolName]}`
    : entry.returns
      ? `\nReturns: ${entry.returns}`
      : '';
  return toErrorWithMessage(err, `${baseMessage}\nExpected signature: ${entry.signature}${usageHint}`);
}

export function assertPlainObjectInput(
  toolName: string,
  input: unknown,
  opts?: { allowUndefined?: boolean; codePrefix?: string },
): Record<string, unknown> {
  if (input === undefined && opts?.allowUndefined) return {};
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    const prefix = opts?.codePrefix ? `${opts.codePrefix} ` : '';
    throw new Error(`${prefix}${toolName} expects a plain object argument, got ${describeValueType(input)}.`);
  }
  return input as Record<string, unknown>;
}

export function guardReadonlyCliInput(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error(
      `[READONLY_CLI_DENIED] run_readonly_cmd input must be an object ({ command, args?, cwd?, timeoutMs? }), got ${describeValueType(input)}.`,
    );
  }
  const rec = input as Record<string, unknown>;
  const rawCommand = rec.command;
  if (typeof rawCommand !== 'string' || rawCommand.trim().length === 0) {
    if ('cmd' in rec && rec.cmd !== undefined) {
      throw new Error('[READONLY_CLI_DENIED] command must be a non-empty string (use "command" instead of "cmd").');
    }
    throw new Error('[READONLY_CLI_DENIED] command must be a non-empty string.');
  }
  const trimmedCmd = rawCommand.trim();
  if (/\s/.test(trimmedCmd)) {
    throw new Error(
      `[READONLY_CLI_DENIED] command "${trimmedCmd}" must not contain whitespace; pass bare binary in "command" and split flags/paths into "args": [...].`,
    );
  }
  if (rec.cwd !== undefined && typeof rec.cwd !== 'string') {
    throw new Error('[READONLY_CLI_DENIED] cwd must be a string.');
  }
  return rec;
}

function validateAffairPatchObject(patch: unknown): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  const p = patch as Record<string, unknown>;
  if (p.action === undefined && p.op !== undefined) {
    throw new Error(
      'Each affair patch must specify action: ADD, UPDATE, DONE, or DROP (use "action": "ADD"|"UPDATE"|"DONE"|"DROP" instead of "op").',
    );
  }
  if (p.key !== undefined && p.affairKey === undefined) {
    throw new Error('Each affair patch must use "affairKey" instead of "key".');
  }
  if (p.summary !== undefined && p.outcome === undefined) {
    throw new Error('Each affair patch must use "outcome" (or "title") instead of "summary".');
  }
}

export function guardBoardAffairsPatchInput(input: unknown): Record<string, unknown> {
  const rec = assertPlainObjectInput('board_affairs_patch', input);
  if (rec.patches === undefined && (rec.ops !== undefined || rec.upsert !== undefined)) {
    throw new Error('board_affairs_patch requires a non-empty "patches" array (use "patches" instead of "ops"/"upsert").');
  }
  if (Array.isArray(rec.patches)) {
    for (const patch of rec.patches) validateAffairPatchObject(patch);
  }
  return rec;
}

function validateBoardDigestPatchItem(patch: unknown): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  const p = patch as Record<string, unknown>;
  if ((p.op === 'SUPERSEDE' || p.op === 'REVOKE') && p.keyId !== undefined && p.targetKeyId === undefined) {
    throw new Error(`board_digest_patch ${p.op} patch must use "targetKeyId" instead of "keyId".`);
  }
}

export function guardBoardDigestPatchInput(input: unknown): Record<string, unknown> {
  const rec = assertPlainObjectInput('board_digest_patch', input);
  if (rec.patches === undefined && rec.ops !== undefined) {
    throw new Error('board_digest_patch requires a non-empty "patches" array (use "patches" instead of "ops").');
  }
  if (Array.isArray(rec.patches)) {
    for (const patch of rec.patches) validateBoardDigestPatchItem(patch);
  }
  return rec;
}

function validateGroupDigestPatchItem(patch: unknown): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('curation_patch_group_digests each patch must be an object.');
  }
  const p = patch as Record<string, unknown>;
  if ((p.op === 'SUPERSEDE' || p.op === 'REVOKE') && p.keyId !== undefined) {
    throw new Error(`curation_patch_group_digests ${p.op} patch must use "targetKeyId" instead of "keyId".`);
  }
  if (p.op === 'REVOKE' && (p.content !== undefined || p.newKeyId !== undefined)) {
    throw new Error('curation_patch_group_digests REVOKE patch only accepts "op", "targetKeyId", and optional "scopeType".');
  }
}

export function guardCurationInput(
  toolName: string,
  input: unknown,
  allowUndefined = false,
): Record<string, unknown> {
  const rec = assertPlainObjectInput(toolName, input, { allowUndefined });
  if (toolName === 'curation_read_active_memory' && Object.keys(rec).length > 0) {
    throw new Error(`${toolName} takes no parameters.`);
  }
  if (toolName === 'curation_patch_group_digests') {
    if (rec.patches === undefined && rec.ops !== undefined) {
      throw new Error(`${toolName} expects "patches" array (use "patches" instead of "ops").`);
    }
    if (Array.isArray(rec.patches)) {
      for (const patch of rec.patches) validateGroupDigestPatchItem(patch);
    }
  }
  if (toolName === 'curation_patch_partner_memories' && rec.ops === undefined && rec.patches !== undefined) {
    throw new Error(`${toolName} expects "ops" array (use "ops" instead of "patches").`);
  }
  return rec;
}
