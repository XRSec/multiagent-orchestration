/**
 * Purpose: Unit tests for A-197 AGY wire mode alignment, qN/qN_other elicitation parity, and interaction_* custom input safety.
 * Context: Verifies host-bypass wire mode mapping, numeric qN ordering, label disambiguation, multi-field custom encoding, and cancel safety.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/a197-agy-ask-question-elicitation.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/harness/*.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ACP_FORM_ELICITATION_METHOD, parseAcpFormElicitation } from '../src/harness/acp-elicitation.ts';
import { AcpPermissionGate, type PermissionTurnEventPayload } from '../src/harness/acp-permission-gate.ts';
import { mapPermissionModeToAgyWire } from '../src/harness/agy-session-helpers.ts';

describe('A-197-1: mapPermissionModeToAgyWire host-bypass alignment', () => {
  it('maps bypass and accept-edits to default while preserving plan, default, and auto', () => {
    assert.equal(mapPermissionModeToAgyWire('bypass'), 'default');
    assert.equal(mapPermissionModeToAgyWire('accept-edits'), 'default');
    assert.equal(mapPermissionModeToAgyWire('default'), 'default');
    assert.equal(mapPermissionModeToAgyWire('plan'), 'plan');
    assert.equal(mapPermissionModeToAgyWire('auto'), 'auto');
  });
});

describe('A-197-2: AGY elicitation qN / qN_other parity', () => {
  it('sorts qN keys numerically (q1, q2, ..., q10) and disambiguates duplicate option labels via labelToConst', () => {
    const parsed = parseAcpFormElicitation({
      mode: 'form',
      message: 'The agent has 3 questions.',
      requestedSchema: {
        properties: {
          q10: {
            type: 'string',
            title: 'Tenth question',
            oneOf: [
              { const: 'v_alpha', title: 'Same' },
              { const: 'v_beta', title: 'Same' },
            ],
          },
          q2: { type: 'string', title: 'Second question' },
          q1: { type: 'string', title: 'First question' },
        },
      },
    });

    assert.deepEqual(
      parsed.questions.map((q) => q.question),
      ['First question', 'Second question', 'Tenth question'],
    );
    assert.deepEqual(parsed.questions[2]?.options, [
      { label: 'Same (v_alpha)' },
      { label: 'Same (v_beta)' },
    ]);

    const reply = parsed.encodeReply({
      requestId: 'r-qn',
      optionId: 'allow',
      answers: {
        'First question': 'one',
        'Second question': 'two',
        'Tenth question': 'Same (v_beta)',
      },
    });
    assert.deepEqual(reply, {
      action: 'accept',
      content: { q1: 'one', q2: 'two', q10: 'v_beta' },
    });
  });

  it('encodes per-question custom answers into qN_other for single-select and multi-select and preserves comma tails without otherKey', () => {
    const parsed = parseAcpFormElicitation({
      mode: 'form',
      message: 'The agent has 4 questions.',
      requestedSchema: {
        properties: {
          q1: {
            type: 'string',
            title: 'Single without other sentinel',
            oneOf: [{ const: 'pg', title: 'PostgreSQL' }],
          },
          q1_other: { type: 'string' },
          q2: {
            type: 'array',
            title: 'Multi mixed',
            items: {
              anyOf: [
                { const: 'auth', title: 'Auth' },
                { const: 'other', title: 'Other' },
              ],
            },
          },
          q2_other: { type: 'string' },
          q3: {
            type: 'array',
            title: 'Multi custom only without other sentinel',
            items: {
              anyOf: [{ const: 'cache', title: 'Cache' }],
            },
          },
          q3_other: { type: 'string' },
          q4: {
            type: 'string',
            title: 'Single without otherKey',
            oneOf: [{ const: 'react', title: 'React' }],
          },
        },
        required: ['q4'],
      },
    });

    const accepted = parsed.encodeReply({
      requestId: 'r-multi',
      optionId: 'allow',
      answers: {
        'Single without other sentinel': 'DuckDB, local',
        'Multi mixed': 'Auth, RateLimit',
        'Multi custom only without other sentinel': 'CustomTelemetry',
        'Single without otherKey': 'React, with Vite and SWC',
      },
    });
    assert.deepEqual(accepted, {
      action: 'accept',
      content: {
        q1_other: 'DuckDB, local',
        q2: ['auth', 'other'],
        q2_other: 'RateLimit',
        q3_other: 'CustomTelemetry',
        q4: 'React, with Vite and SWC',
      },
    });
  });

  it('preserves explicit qN_other text when caller passes other sentinel on single-select and multi-select with hasOtherChoice', () => {
    const parsed = parseAcpFormElicitation({
      mode: 'form',
      message: 'The agent has 2 questions.',
      requestedSchema: {
        properties: {
          q1: {
            type: 'string',
            title: 'Primary store',
            oneOf: [
              { const: 'pg', title: 'PostgreSQL' },
              { const: 'other', title: 'Other' },
            ],
          },
          q1_other: { type: 'string' },
          q2: {
            type: 'array',
            title: 'Extensions',
            items: {
              anyOf: [
                { const: 'pgvector', title: 'pgvector' },
                { const: 'other', title: 'Other' },
              ],
            },
          },
          q2_other: { type: 'string' },
        },
      },
    });

    const accepted = parsed.encodeReply({
      requestId: 'r-other-sentinel',
      optionId: 'allow',
      answers: {
        q1: 'other',
        q1_other: 'DuckDB',
        q2: 'pgvector, other',
        q2_other: 'TimescaleDB',
      },
    });
    assert.deepEqual(accepted, {
      action: 'accept',
      content: {
        q1: 'other',
        q1_other: 'DuckDB',
        q2: ['pgvector', 'other'],
        q2_other: 'TimescaleDB',
      },
    });
  });

  it('returns cancel when user cancels or required fields are unanswered, and decline only on invalid boolean/unsupported', () => {
    const parsed = parseAcpFormElicitation({
      mode: 'form',
      message: 'Required form',
      requestedSchema: {
        properties: {
          q1: { type: 'string', title: 'Required field' },
          q2: { type: 'boolean', title: 'Confirm?' },
        },
        required: ['q1'],
      },
    });

    assert.deepEqual(parsed.encodeReply({ requestId: 'r1', cancelled: true }), { action: 'cancel' });
    assert.deepEqual(parsed.encodeReply({ requestId: 'r1', optionId: 'deny' }), { action: 'cancel' });
    assert.deepEqual(
      parsed.encodeReply({ requestId: 'r1', optionId: 'allow', answers: { 'Confirm?': 'Yes' } }),
      { action: 'cancel' },
    );
    assert.deepEqual(
      parsed.encodeReply({ requestId: 'r1', optionId: 'allow', answers: { 'Required field': 'ok', 'Confirm?': 'not-bool' } }),
      { action: 'decline' },
    );
  });
});

describe('A-197-3: session/request_permission custom input safety for interactive questions', () => {
  it('cancels interaction_* and ask_question instead of falling back to options[0] when customText/answers do not match preset options', async () => {
    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({ policy: 'auto-allow', emitEvent: (ev) => events.push(ev) });

    // interaction_* with unmatched customText
    const p1 = gate.handleServerRequest('session/request_permission', {
      toolCall: { toolCallId: 'interaction_99', title: 'Select rollout ring' },
      options: [
        { optionId: 'ring_canary', name: 'Canary', kind: 'allow_once' },
        { optionId: 'ring_prod', name: 'Production', kind: 'allow_once' },
      ],
    });
    const req1 = events.at(-1);
    assert.ok(req1 && req1.kind === 'permission_requested');

    gate.respondPermission({
      requestId: req1.requestId,
      optionId: 'allow',
      customText: 'Deploy to shadow cluster first',
    });
    assert.deepEqual(await p1, { outcome: { outcome: 'cancelled' } });
    const res1 = events.at(-1);
    assert.ok(res1 && res1.kind === 'permission_resolved');
    assert.equal(res1.outcome, 'cancelled');
    assert.equal(res1.reason, 'unmatched_custom_text');
    assert.match(res1.explanation ?? '', /Deploy to shadow cluster first/);

    // ask_question via session/request_permission with unmatched answers
    const p2 = gate.handleServerRequest('session/request_permission', {
      toolCall: { toolCallId: 'call_ask_1', name: 'ask_question', title: 'ask_question' },
      options: [
        { optionId: 'opt_1', name: 'PostgreSQL', kind: 'allow_once' },
        { optionId: 'opt_2', name: 'SQLite', kind: 'allow_once' },
      ],
    });
    const req2 = events.at(-1);
    assert.ok(req2 && req2.kind === 'permission_requested');
    gate.respondPermission({
      requestId: req2.requestId,
      optionId: 'allow',
      answers: { ask_question: 'DuckDB' },
    });
    assert.deepEqual(await p2, { outcome: { outcome: 'cancelled' } });
    const res2 = events.at(-1);
    assert.ok(res2 && res2.kind === 'permission_resolved');
    assert.equal(res2.outcome, 'cancelled');
    assert.match(res2.explanation ?? '', /DuckDB/);

    // Normal non-question permission still resolves allow_once on optionId: 'allow'
    const gateAsk = new AcpPermissionGate({ policy: 'ask', emitEvent: (ev) => events.push(ev) });
    const p3 = gateAsk.handleServerRequest('session/request_permission', {
      toolCall: { title: 'Bash' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    const req3 = events.at(-1);
    assert.ok(req3 && req3.kind === 'permission_requested');
    gateAsk.respondPermission({ requestId: req3.requestId, optionId: 'allow', customText: 'ok' });
    assert.deepEqual(await p3, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // Elicitation cancel resolves { action: 'cancel' }
    const p4 = gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, {
      mode: 'form',
      message: 'Pick mode',
      requestedSchema: { properties: { q1: { type: 'string', title: 'Mode' } }, required: ['q1'] },
    });
    const req4 = events.at(-1);
    assert.ok(req4 && req4.kind === 'permission_requested');
    gate.respondPermission({ requestId: req4.requestId, optionId: 'allow', answers: {} });
    assert.deepEqual(await p4, { action: 'cancel' });
  });
});
