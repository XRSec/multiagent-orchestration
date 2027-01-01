/**
 * Purpose: Unit tests for A-176 curation schema alignment, read_delta pagination parameters, and curation error hints.
 * Context: Verifies CURATION_TOOL_SCHEMAS.curation_patch_group_digests oneOf structure, curation_read_delta schema, and guardCurationInput / attachSchemaHintToError behavior.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/a176-curation-schema-and-hints.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, erasableSyntaxOnly TS).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  attachSchemaHintToError,
  createCurationTools,
  executeCodemode,
  type MemoryCurationToolBridge,
} from '../src/index.ts';
import { CURATION_TOOL_SCHEMAS } from '../src/codemode/tool-schemas.ts';

interface SchemaVariant {
  readonly properties: Record<string, unknown>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

function makeFakeZodError(path: (string | number)[], message: string): Error {
  const err = new Error(JSON.stringify([{ path, message }], null, 2));
  err.name = 'ZodError';
  (err as Error & { issues: Array<{ path: (string | number)[]; message: string }> }).issues = [{ path, message }];
  return err;
}

describe('A-176: curation schema alignment & schema-guided error hints', () => {
  it('defines explicit oneOf variants on CURATION_TOOL_SCHEMAS.curation_patch_group_digests without prefix/keyId on SUPERSEDE/REVOKE', () => {
    const entry = CURATION_TOOL_SCHEMAS.curation_patch_group_digests;
    assert.ok(entry);
    assert.match(entry.description, /ADD.*keyId\/prefix\/content/);
    assert.match(entry.description, /SUPERSEDE.*targetKeyId\/newKeyId\/content/);
    assert.match(entry.description, /REVOKE.*targetKeyId/);

    const patchesProp = (entry.inputSchema as { properties: { patches: { items: { oneOf: SchemaVariant[] } } } }).properties.patches;
    const variants = patchesProp.items.oneOf;
    assert.equal(variants.length, 3);

    const byOp = new Map(
      variants.map((v) => [(v.properties.op as { const: string }).const, v]),
    );
    const addSchema = byOp.get('ADD')!;
    const supersedeSchema = byOp.get('SUPERSEDE')!;
    const revokeSchema = byOp.get('REVOKE')!;

    assert.ok(addSchema && supersedeSchema && revokeSchema);
    assert.equal(addSchema.additionalProperties, false);
    assert.equal(supersedeSchema.additionalProperties, false);
    assert.equal(revokeSchema.additionalProperties, false);

    assert.deepEqual(addSchema.required, ['op', 'content']);
    assert.ok(Object.hasOwn(addSchema.properties, 'prefix'));
    assert.ok(Object.hasOwn(addSchema.properties, 'keyId'));

    assert.deepEqual(supersedeSchema.required, ['op', 'targetKeyId', 'content']);
    assert.equal(Object.hasOwn(supersedeSchema.properties, 'prefix'), false);
    assert.equal(Object.hasOwn(supersedeSchema.properties, 'keyId'), false);
    assert.ok(Object.hasOwn(supersedeSchema.properties, 'targetKeyId'));
    assert.ok(Object.hasOwn(supersedeSchema.properties, 'newKeyId'));

    assert.deepEqual(revokeSchema.required, ['op', 'targetKeyId']);
    assert.equal(Object.hasOwn(revokeSchema.properties, 'prefix'), false);
    assert.equal(Object.hasOwn(revokeSchema.properties, 'keyId'), false);
    assert.equal(Object.hasOwn(revokeSchema.properties, 'content'), false);
    assert.ok(Object.hasOwn(revokeSchema.properties, 'targetKeyId'));
  });

  it('documents limit, offset, maxBytes, includeMemories, and v2 return fields on CURATION_TOOL_SCHEMAS', () => {
    const entry = CURATION_TOOL_SCHEMAS.curation_read_delta;
    assert.ok(entry);
    assert.match(entry.signature, /limit\?, offset\?, maxBytes\?, includeMemories\?/);
    const docText = `${entry.description}\n${entry.returns ?? ''}`;
    for (const field of [
      'evidence',
      'memories',
      'budget',
      'snapshotBound',
      'lastEvidenceId',
      'offset',
      'nextOffset',
      'total',
      'hasMore',
      'hasBacklog',
      'remainingCount',
      'truncatedCount',
    ]) {
      assert.ok(docText.includes(field), `Missing field ${field} in description/returns`);
    }
    const props = (entry.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    assert.deepEqual(Object.keys(props).sort(), ['includeMemories', 'limit', 'maxBytes', 'offset']);
    assert.equal(props.limit.minimum, 1);
    assert.equal(props.limit.maximum, 500);
    assert.equal(props.maxBytes.minimum, 4000);
    assert.equal(props.maxBytes.maximum, 40000);
    assert.equal(props.includeMemories.type, 'boolean');

    const activeEntry = CURATION_TOOL_SCHEMAS.curation_read_active_memory;
    assert.ok(activeEntry);
    assert.equal(activeEntry.signature, 'curation_read_active_memory()');
    assert.match(activeEntry.returns ?? '', /scope.*memories.*budget/);
  });

  it('attaches concise schema hints to curation validation/Zod errors while preserving [CURATION_SCOPE_FORBIDDEN] and [CURATION_BUDGET_EXCEEDED]', async () => {
    const budget = {
      activeCount: 0,
      activeBytes: 0,
      softLimitBytes: 6_144,
      hardLimitBytes: 12_288,
      overSoftLimit: false,
      overHardLimit: false,
    };
    const bridge: MemoryCurationToolBridge = {
      readDelta: (input) => ({
        evidence: input ? [input as Record<string, unknown>] : [],
        memories: [],
        budget,
        snapshotBound: '2026-01-01T00:00:00.000Z',
        lastEvidenceId: '',
        offset: 0,
        nextOffset: 0,
        total: 0,
        hasMore: false,
        hasBacklog: false,
        remainingCount: 0,
        truncatedCount: 0,
      }),
      readActiveMemory: () => ({
        scope: { mode: 'group', targetId: 'group1' },
        memories: [],
        budget,
      }),
      patchGroupDigests: () => {
        throw makeFakeZodError(['patches', 0, 'prefix'], 'Invalid literal value, expected "S"');
      },
      patchPartnerMemories: () => {
        throw new Error('[CURATION_SCOPE_FORBIDDEN] Invalid scope or snapshot.');
      },
      advanceWatermark: () => ({
        advanced: true,
        lastReviewedAt: '2026-01-01T00:00:00.000Z',
        lastReviewedId: '',
        hasBacklog: false,
        remainingCount: 0,
      }),
    };
    const tools = createCurationTools(bridge);

    const deltaRes = await tools.curation_read_delta({ limit: 10, offset: 0, maxBytes: 8_000, includeMemories: true });
    assert.deepEqual(deltaRes.evidence, [{ limit: 10, offset: 0, maxBytes: 8_000, includeMemories: true }]);

    const activeRes = await tools.curation_read_active_memory();
    assert.deepEqual(activeRes, { scope: { mode: 'group', targetId: 'group1' }, memories: [], budget });

    const described = await tools.describe_tools();
    assert.equal(described.tools.length, 5);

    await assert.rejects(
      () => tools.curation_patch_group_digests({ patches: [{ op: 'REVOKE', targetKeyId: 'S-1', keyId: 'S-1' }] as never }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /REVOKE patch must use "targetKeyId" instead of "keyId"/);
        assert.match(err.message, /Expected signature: curation_patch_group_digests/);
        assert.match(err.message, /Hint: ADD:.*SUPERSEDE:.*REVOKE:/);
        return true;
      },
    );

    await assert.rejects(
      () => tools.curation_patch_group_digests({ patches: [{ op: 'ADD', scopeType: 'group', prefix: 'U', content: 'x' }] as never }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Validation failed \(patches\.0\.prefix: Invalid literal value/);
        assert.match(err.message, /Expected signature: curation_patch_group_digests/);
        return true;
      },
    );

    await assert.rejects(
      () => tools.curation_patch_partner_memories({ ops: [] }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, '[CURATION_SCOPE_FORBIDDEN] Invalid scope or snapshot.');
        return true;
      },
    );

    const sandboxRes = await executeCodemode({
      code: 'return await tools.curation_patch_group_digests({ patches: [{ op: "ADD", scopeType: "group", prefix: "U", content: "x" }] });',
      tools: tools as unknown as Record<string, unknown>,
    });
    assert.equal(sandboxRes.ok, false);
    assert.equal((sandboxRes.error ?? '').match(/Expected signature:/g)?.length, 1);

    const directZodHint = attachSchemaHintToError('curation_read_delta', makeFakeZodError(['offset'], 'Number must be >= 0'));
    assert.match(directZodHint.message, /Validation failed \(offset: Number must be >= 0\)/);
    assert.match(directZodHint.message, /Expected signature: curation_read_delta/);

    const budgetErr = attachSchemaHintToError(
      'curation_patch_group_digests',
      new Error('[CURATION_BUDGET_EXCEEDED] beforeBytes=10000 projectedBytes=13000 hardLimitBytes=12288'),
    );
    assert.equal(budgetErr.message, '[CURATION_BUDGET_EXCEEDED] beforeBytes=10000 projectedBytes=13000 hardLimitBytes=12288');
  });
});
