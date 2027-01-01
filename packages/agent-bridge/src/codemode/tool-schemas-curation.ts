/**
 * Purpose: Complete self-describing parameter and return-shape schemas for all 5 `curation_*` codemode tools.
 * Context: Keeps tool-schemas.ts under the 500-line ceiling while aligning curation_patch_group_digests oneOf variants, curation_read_delta, and curation_read_active_memory contracts.
 * Exports/Usage: Export CURATION_TOOL_SCHEMAS.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS) and ./tool-schemas-control.ts.
 */
import {
  BOOL,
  NUM,
  STR,
  schemaArr,
  schemaObj,
  type CodemodeToolSchemaEntry,
} from './tool-schemas-control.ts';

export const CURATION_TOOL_SCHEMAS: Readonly<Record<string, CodemodeToolSchemaEntry>> = {
  curation_read_delta: {
    name: 'curation_read_delta',
    signature: 'curation_read_delta({ limit?, offset?, maxBytes?, includeMemories? }?)',
    description:
      'Read a non-destructive byte-budgeted evidence micro-batch page (limit 1..500, maxBytes 4000..40000 default 24000, clamped to bounds). Active memories are included by default only at offset 0 (omit on offset > 0 unless includeMemories: true). Repeat while hasMore; re-read earlier offsets (0 <= offset <= nextOffset) anytime.',
    returns: '{ evidence, memories?, budget, snapshotBound, lastEvidenceId, offset, nextOffset, total, hasMore, hasBacklog, remainingCount, truncatedCount }',
    inputSchema: schemaObj({
      limit: { ...NUM, minimum: 1, maximum: 500 },
      offset: { ...NUM, minimum: 0 },
      maxBytes: { ...NUM, minimum: 4000, maximum: 40000 },
      includeMemories: BOOL,
    }),
  },
  curation_read_active_memory: {
    name: 'curation_read_active_memory',
    signature: 'curation_read_active_memory()',
    description:
      'Read the current live active memories and byte-budget summary for the bound scope without fetching evidence. Use this to verify post-patch state before curation_advance_watermark.',
    returns: '{ scope: { mode, targetId }, memories, budget }',
    inputSchema: schemaObj({}),
  },
  curation_patch_group_digests: {
    name: 'curation_patch_group_digests',
    signature: 'curation_patch_group_digests({ patches })',
    description:
      'Patch bound group digests only (scopeType "group", S- keys, <= 1500 chars per item, 6144 B soft / 12288 B shrink-safe hard cap). ADD uses keyId/prefix/content; SUPERSEDE uses targetKeyId/newKeyId/content; REVOKE uses targetKeyId only.',
    returns: '{ digests, budget, warnings? }',
    inputSchema: schemaObj(
      {
        patches: schemaArr({
          oneOf: [
            schemaObj(
              { op: { const: 'ADD' }, scopeType: { const: 'group' }, prefix: { const: 'S' }, keyId: STR, content: STR },
              ['op', 'content'],
            ),
            schemaObj(
              { op: { const: 'SUPERSEDE' }, scopeType: { const: 'group' }, targetKeyId: STR, newKeyId: STR, content: STR },
              ['op', 'targetKeyId', 'content'],
            ),
            schemaObj(
              { op: { const: 'REVOKE' }, scopeType: { const: 'group' }, targetKeyId: STR },
              ['op', 'targetKeyId'],
            ),
          ],
        }),
      },
      ['patches'],
    ),
  },
  curation_patch_partner_memories: {
    name: 'curation_patch_partner_memories',
    signature: 'curation_patch_partner_memories({ ops })',
    description: 'Patch bound partner memory (<= 1500 chars per item). Specify conversationId only for a group_private membership.',
    returns: '{ memories, budget, warnings? }',
    inputSchema: schemaObj(
      {
        ops: schemaArr(
          schemaObj(
            {
              op: { enum: ['UPSERT', 'REVOKE'] },
              tier: { enum: ['dm', 'group_private'] },
              keyId: STR,
              conversationId: STR,
              category: { enum: ['preference', 'decision', 'fact', 'workflow'] },
              content: STR,
            },
            ['op', 'tier', 'keyId'],
          ),
        ),
      },
      ['ops'],
    ),
  },
  curation_advance_watermark: {
    name: 'curation_advance_watermark',
    signature: 'curation_advance_watermark({ snapshotBound? }?)',
    description: 'After reading the full micro-batch and verifying active memory, acknowledge the completed snapshot.',
    returns: '{ advanced: true, lastReviewedAt, lastReviewedId, hasBacklog, remainingCount }',
    inputSchema: schemaObj({ snapshotBound: STR }),
  },
};
