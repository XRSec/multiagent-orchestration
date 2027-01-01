/**
 * Purpose: Unit & transport tests for A-189 Wave 1B upstream Claude Code updates in @multiagent/agent-bridge.
 * Context: Covers effort 'default' pass-through, fastMode co-preservation, ANTHROPIC_LOG stripping, LF-only transport, P1 wire frames/429/redaction, and P2 network release.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/a189-claude-upstream-updates.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  EFFORT_LEVELS,
  PartnerManifestSchema,
  SESSION_LOGIN_REFUSALS,
  SessionRuntimeConfigPatchSchema,
  attachLfLineReader,
  buildClaudeChildEnv,
  buildClaudeSettingsJson,
  clampEffortForClaude,
  computeNetworkInterfaceFingerprint,
  createDefaultBuiltInArtifact,
  createStdioClaudeTransport,
  extractClaudeTurnFailure,
  extractTurnError,
  parseClaudeRateLimitEvent,
  parseClaudeToolIdentity,
  splitLfLines,
  stripAnthropicLogFromEnv,
  unwrapClaude429Wrapper,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import { buildClaudeFlagSettingsPatch } from '../src/harness/claude-session-helpers.ts';
import { syncAgySessionConfig } from '../src/harness/agy-session-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createMockClaudeFactory() {
  const spawnSpecs: ClaudeSpawnSpec[] = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  let closedCount = 0;
  const factory: ClaudeStreamTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    return {
      pid: 42424,
      async send(frame) { sentFrames.push(frame); },
      onFrame(handler) { frameListeners.add(handler); return () => frameListeners.delete(handler); },
      onClose() { return () => {}; },
      async close() { closedCount += 1; },
    } satisfies ClaudeStreamTransport;
  };
  return {
    spawnSpecs,
    sentFrames,
    get closedCount() { return closedCount; },
    factory,
    emit: (frame: Record<string, unknown>) => { for (const h of [...frameListeners]) h(frame); },
  };
}

describe('A-189 P0: Effort default pass-through & fastMode co-preservation', () => {
  it('includes default in EFFORT_LEVELS and supports fastMode in contracts & CC settings', async () => {
    assert.deepEqual(EFFORT_LEVELS, ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    const manifest = PartnerManifestSchema.parse({
      id: 'fast-partner',
      name: 'Fast Partner',
      description: 'Fast mode test',
      defaultEffort: 'default',
      fastMode: true,
      nativeTools: ['Read'],
      mcpServers: [],
    });
    assert.equal(manifest.defaultEffort, 'default');
    assert.equal(manifest.fastMode, true);
    assert.equal(SessionRuntimeConfigPatchSchema.parse({ effortLevel: 'default', fastMode: true }).fastMode, true);

    assert.equal(clampEffortForClaude('default'), undefined);
    assert.equal(buildClaudeSettingsJson({ effortLevel: 'default' }), undefined);
    assert.deepEqual(
      JSON.parse(buildClaudeSettingsJson({ effortLevel: 'default', fastMode: true, ultracode: true }) ?? '{}'),
      { ultracode: true, fastMode: true },
    );

    assert.equal(buildClaudeFlagSettingsPatch({ nextUltracode: false, nextFastMode: false, patch: { effortLevel: 'default' } }), undefined);
    assert.deepEqual(
      buildClaudeFlagSettingsPatch({ nextUltracode: true, nextFastMode: true, patch: { effortLevel: 'high' } }),
      { ultracode: true, fastMode: true, effortLevel: 'high' },
    );
    assert.deepEqual(
      buildClaudeFlagSettingsPatch({ nextUltracode: true, nextFastMode: true, patch: { ultracode: false } }),
      { ultracode: false, fastMode: true },
    );
    assert.deepEqual(
      buildClaudeFlagSettingsPatch({ nextUltracode: false, nextFastMode: true, patch: { effortLevel: 'default' } }),
      { fastMode: true },
    );

    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'fast-cc', harness: 'claude-code' });
    const handle = await adapter.openSession({
      sessionId: 'cc-fast-1',
      artifact,
      cwd: process.cwd(),
      effortLevel: 'default',
      fastMode: true,
      ultracode: true,
    });
    cleanups.push(() => handle.close());

    const settingsIdx = mock.spawnSpecs[0]!.args.indexOf('--settings');
    assert.ok(settingsIdx >= 0);
    const startupSettings = JSON.parse(mock.spawnSpecs[0]!.args[settingsIdx + 1]!);
    assert.equal('effortLevel' in startupSettings, false);
    assert.equal(startupSettings.fastMode, true);
    assert.equal(startupSettings.ultracode, true);

    await handle.updateSessionConfig({ effortLevel: 'max' });
    assert.deepEqual((mock.sentFrames.at(-1) as { request: unknown }).request, {
      subtype: 'apply_flag_settings',
      settings: { ultracode: true, fastMode: true, effortLevel: 'max' },
    });
  });

  it('treats effortLevel "default" as unset/pass-through on AGY/ACP helpers', async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const factory: AcpTransportFactory = async () => ({
      async request<T>(method: string, params?: unknown): Promise<T> {
        requests.push({ method, params });
        if (method === 'initialize') return { protocolVersion: 1 } as T;
        if (method === 'session/new') return { sessionId: 'agy-default-1', configOptions: [{ id: 'thought_level', category: 'thought_level' }] } as T;
        return {} as T;
      },
      async notify() {},
      onNotification: () => () => {},
      onServerRequest: () => {},
      async close() {},
    } satisfies AcpTransport);

    const adapter = new AgyHarnessAdapter({ transportFactory: factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'agy-def', harness: 'agy' });
    const handle = await adapter.openSession({
      artifact,
      cwd: process.cwd(),
      effortLevel: 'default',
    });
    cleanups.push(() => handle.close());

    assert.equal(
      requests.some((r) => r.method === 'session/set_config_option' && (r.params as { value?: string }).value === 'default'),
      false,
    );

    const beforeLen = requests.length;
    await syncAgySessionConfig({
      transport: await factory({ command: 'agy', args: [], cwd: process.cwd() }),
      sessionId: 'agy-default-1',
      configOptions: [{ id: 'thought_level', category: 'thought_level' }],
      patch: { effortLevel: 'default' },
    });
    assert.equal(requests.length, beforeLen);
  });
});

describe('A-189 P0: ANTHROPIC_LOG stripping, STARTUP_FAILURE_RESULTS, & LF-only transport', () => {
  it('strips ANTHROPIC_LOG case-insensitively and sets CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1 unless overridden', () => {
    const stripped = stripAnthropicLogFromEnv({
      ANTHROPIC_LOG: 'debug',
      anthropic_log: 'info',
      Anthropic_Log: 'trace',
      OTHER: 'keep',
    });
    assert.deepEqual(stripped, { OTHER: 'keep' });

    const defaultEnv = buildClaudeChildEnv({ PATH: '/usr/bin', ANTHROPIC_LOG: 'debug' }, { anthropic_log: 'warn' });
    assert.equal('ANTHROPIC_LOG' in defaultEnv, false);
    assert.equal('anthropic_log' in defaultEnv, false);
    assert.equal(defaultEnv.CLAUDE_CODE_STARTUP_FAILURE_RESULTS, '1');

    const overriddenEnv = buildClaudeChildEnv({ PATH: '/usr/bin' }, { CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '0' });
    assert.equal(overriddenEnv.CLAUDE_CODE_STARTUP_FAILURE_RESULTS, '0');
  });

  it('splits strictly on LF/CRLF and preserves U+2028/U+2029 inside stream-json frames', async () => {
    const lines: string[] = [];
    const stream = new PassThrough();
    const reader = attachLfLineReader(stream, (line) => lines.push(line));
    stream.write('{"a":"hello\u2028world"}\r\n{"b":"foo\u2029bar"}\n');
    stream.end();
    await new Promise((r) => setTimeout(r, 10));
    reader.close();
    assert.deepEqual(lines, ['{"a":"hello\u2028world"}', '{"b":"foo\u2029bar"}']);
    assert.deepEqual(splitLfLines('x\u2028y\r\nz\u2029w\nq'), ['x\u2028y', 'z\u2029w', 'q']);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a189-stdio-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(dir, 'fake-claude-ls.mjs');
    fs.writeFileSync(
      script,
      [
        '#!/usr/bin/env node',
        'process.stdout.write(JSON.stringify({',
        '  type: "system",',
        '  subtype: "init",',
        '  hasAnthropicLog: Object.keys(process.env).some(k => k.toUpperCase() === "ANTHROPIC_LOG"),',
        '  startupResults: process.env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS,',
        '  text: "line1\\u2028line2\\u2029line3",',
        '}) + "\\n");',
      ].join('\n'),
      { mode: 0o755 },
    );

    const transport = await createStdioClaudeTransport({
      command: script,
      args: [],
      cwd: dir,
      env: { anthropic_log: 'debug', ANTHROPIC_LOG: 'trace' },
    });
    cleanups.push(() => transport.close());
    const frame = await new Promise<Record<string, unknown>>((resolve) => {
      transport.onFrame(resolve);
    });
    assert.equal(frame.hasAnthropicLog, false);
    assert.equal(frame.startupResults, '1');
    assert.equal(frame.text, 'line1\u2028line2\u2029line3');
  });
});

describe('A-189 P1: Startup failure redaction, 429 unwrapping, wire frames, subagent guard & MCP prefix', () => {
  it('parses startup_failure_reason and redacts proxy user:pass@ credentials on proxy_invalid', () => {
    const extracted = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      startup_failure_reason: 'proxy_invalid',
      result: 'Proxy failed for http://alice:superSecret99@proxy.corp:8080/v1',
    });
    assert.equal(extracted.code, 'proxy_invalid');
    assert.equal(extracted.message.includes('alice'), false);
    assert.equal(extracted.message.includes('superSecret99'), false);
    assert.match(extracted.message, /http:\/\/\[REDACTED\]:\[REDACTED\]@proxy\.corp:8080\/v1/);
  });

  it('unwraps CLI 429 wrappers with <=3 gateway labels, 5-hour/weekly mapping, and exact resetsAt', () => {
    const unwrapped5h = unwrapClaude429Wrapper(
      'API Error: Request rejected (429) · gateway-alpha · 5-hour · resetsAt=2026-12-26T09:00:00Z · extra-ignored',
    );
    assert.ok(unwrapped5h);
    assert.equal(unwrapped5h.labels.length, 3);
    assert.equal(unwrapped5h.rateLimitType, 'five_hour');
    assert.equal(unwrapped5h.isWeeklyBlocker, false);
    assert.equal(unwrapped5h.resetsAt, '2026-12-26T09:00:00Z');

    const extractedWeekly = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      resetsAt: '2026-12-30T00:00:00Z',
      result: 'API Error: Request rejected (429) · gw-1 · seven_day_opus',
    });
    assert.match(extractedWeekly.message, /HTTP 429 \(seven_day_opus\)/);
    assert.match(extractedWeekly.message, /2026-12-30T00:00:00Z/);

    const rlSonnet = parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: { rateLimitType: 'seven_day_sonnet', status: 'rejected', resetsAt: 1798300000 },
    });
    assert.equal(rlSonnet?.isWeeklyBlocker, true);
    assert.equal(rlSonnet?.rateLimitType, 'seven_day_sonnet');
    assert.equal(rlSonnet?.resetsAt, 1798300000);
    assert.equal(rlSonnet?.shouldEmitNotice, true);
  });

  it('handles wire frames in ClaudeSessionHandle without corrupting final text and guards subagent errors', async () => {
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'p1-test', harness: 'claude-code' });
    const handle = await adapter.openSession({
      sessionId: 'cc-p1-1',
      artifact,
      cwd: process.cwd(),
      permissionPolicy: 'auto-allow',
      fastMode: true,
    });
    cleanups.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    const turnPromise = handle.sendPrompt({ turnId: 'turn-p1', text: 'Go' });
    mock.emit({ type: 'system', subtype: 'init', session_id: 'ext-1', fast_mode_state: 'cooldown', fast_mode_disabled_reason: 'rate_cooldown' });
    mock.emit({ type: 'system', subtype: 'init', session_id: 'ext-1', fast_mode_state: 'cooldown', fast_mode_disabled_reason: 'rate_cooldown' });
    mock.emit({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', status: 'allowed_warning', resetsAt: '2026-12-26T10:00:00Z' } });
    mock.emit({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'spend', status: 'allowed' } });
    mock.emit({ type: 'system', subtype: 'model_refusal_fallback', requested_model: 'claude-opus-5-6', fallback_model: 'claude-sonnet-5-6', reason: 'policy' });
    mock.emit({ type: 'system', subtype: 'model_restriction', model: 'claude-opus-5-6', reason: 'tier_restricted' });
    mock.emit({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 500, status: 529 });
    mock.emit({ type: 'system', subtype: 'status', status: 'compacting' });
    mock.emit({ type: 'system', subtype: 'compact_boundary', uuid: 'cb-1', compact_metadata: { trigger: 'auto', pre_tokens: 150000 } });
    mock.emit({ type: 'system', subtype: 'compact_boundary', uuid: 'cb-1', compact_metadata: { trigger: 'auto', pre_tokens: 150000 } });
    mock.emit({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed', summary: 'Background scan done' });

    // Subagent error frame with parent_tool_use_id must NOT fail main turn
    mock.emit({ type: 'result', parent_tool_use_id: 'tool-sub-1', is_error: true, result: 'Quota exceeded in subagent' });
    mock.emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Clean final answer.' }] } });
    mock.emit({ type: 'result', subtype: 'success', is_error: false });
    await turnPromise;

    const notices = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'status_notice' }> => e.kind === 'status_notice');
    assert.equal(notices.filter((n) => n.subtype === 'fast_mode_downgrade').length, 1);
    assert.equal(notices.filter((n) => n.subtype === 'compact_boundary').length, 1);
    assert.equal(notices.filter((n) => n.subtype === 'rate_limit').length, 1);
    assert.ok(notices.some((n) => n.subtype === 'model_refusal_fallback'));
    assert.ok(notices.some((n) => n.subtype === 'model_restriction'));
    assert.ok(notices.some((n) => n.subtype === 'api_retry'));
    assert.ok(notices.some((n) => n.subtype === 'task_notification'));
    assert.equal(events.some((e) => e.kind === 'turn_error'), false);

    const textDeltas = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'text_delta' }> => e.kind === 'text_delta');
    assert.equal(textDeltas.map((d) => d.delta).join(''), 'Clean final answer.');
  });

  it('classifies result-only SESSION_LOGIN_REFUSALS when no assistant envelope arrived & strips mcp__claude_ai_', async () => {
    assert.ok(SESSION_LOGIN_REFUSALS.length > 0);
    const loginFailure = extractClaudeTurnFailure(
      { type: 'result', is_error: true, result: 'Not logged in · Please run /login' },
      { sawAssistantEnvelope: false },
    );
    assert.equal(loginFailure.code, 'SESSION_LOGIN_REFUSAL');
    assert.equal(loginFailure.reauthRequired, true);

    const postAssistant = extractClaudeTurnFailure(
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Please run /login' },
      { sawAssistantEnvelope: true },
    );
    assert.equal(postAssistant.code, 'error_during_execution');
    assert.equal(postAssistant.reauthRequired, undefined);

    assert.deepEqual(parseClaudeToolIdentity('mcp__claude_ai_Slack__post_message', []), {
      kind: 'mcp',
      serverName: 'Slack',
      toolName: 'post_message',
      canonicalName: 'mcp__Slack__post_message',
    });
    assert.deepEqual(parseClaudeToolIdentity('mcp__claude_ai_mbot-runtime__board_read', ['mbot-runtime']), {
      kind: 'mcp',
      serverName: 'mbot-runtime',
      toolName: 'board_read',
      canonicalName: 'mcp__mbot-runtime__board_read',
    });
  });
});

describe('A-189 P2: Network-change idle CC process release', () => {
  it('computes deterministic IP fingerprints and recycles idle CC handle on network change', async () => {
    const fp1 = computeNetworkInterfaceFingerprint(() => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.10/24' }],
    }));
    const fp2 = computeNetworkInterfaceFingerprint(() => ({
      en0: [{ address: '10.8.0.42', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '10.8.0.42/24' }],
    }));
    assert.equal(fp1, 'en0:IPv4:192.168.1.10');
    assert.notEqual(fp1, fp2);

    let currentFp = fp1;
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({
      transportFactory: mock.factory,
      releaseOnNetworkChange: true,
      getNetworkFingerprint: () => currentFp,
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'p2-net', harness: 'claude-code' });
    const handle = await adapter.openSession({ sessionId: 'cc-net-1', artifact, cwd: process.cwd() });
    cleanups.push(() => handle.close());

    assert.equal(handle.getState().state, 'idle');
    currentFp = fp2;
    await assert.rejects(() => handle.sendPrompt({ text: 'after vpn' }), /network interface change/i);
    assert.equal(handle.getState().state, 'closed');
    assert.equal(mock.closedCount, 1);
  });
});
