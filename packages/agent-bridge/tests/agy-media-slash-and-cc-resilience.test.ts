/**
 * Purpose: Unit and adapter integration tests for AGY inline media cap, slash detection, storage-full exit diagnosis, and Claude MCP auth cache cleanup.
 * Context: Verifies P1/P2 resilience hardening across agy-media-and-diagnostics, agy-session-helpers, agy-session-handle, and claude-code-adapter.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/agy-media-slash-and-cc-resilience.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES,
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  SLASH_COMMAND_PATTERN,
  applyAntigravityInlineMediaCap,
  clearClaudeMcpNeedsAuthCache,
  createDefaultBuiltInArtifact,
  diagnoseAgyExitStorageFull,
  estimateBase64DecodedBytes,
  isClaudeStreamInterruptedError,
  isNativeSlashCommand,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ImageAttachment,
  type McpLifecycleManager,
  type NormalizedTurnEvent,
  type PreparedMcpGatewaySession,
} from '../src/index.ts';
import {
  buildAcpPromptBlocks,
  buildAgySpawnEnv,
  escapeAgyContextSlashCommands,
} from '../src/harness/agy-session-helpers.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const task = cleanupQueue.pop();
    if (task) await task();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeBase64OfDecodedBytes(decodedBytes: number): string {
  const groups = Math.ceil(decodedBytes / 3);
  const rem = decodedBytes % 3;
  if (rem === 0) return 'A'.repeat(groups * 4);
  if (rem === 1) return `${'A'.repeat(groups * 4 - 2)}==`;
  return `${'A'.repeat(groups * 4 - 1)}=`;
}

describe('P1: SLASH_COMMAND_PATTERN, isNativeSlashCommand, and context slash escaping', () => {
  it('classifies native slash commands accurately without misclassifying absolute paths', () => {
    assert.equal(SLASH_COMMAND_PATTERN.test('/compact'), true);
    assert.equal(isNativeSlashCommand('/compact'), true);
    assert.equal(isNativeSlashCommand('/plan fix the bug'), true);
    assert.equal(isNativeSlashCommand('   /review-pr 42'), true);
    assert.equal(isNativeSlashCommand('/commit\nbody line'), true);

    assert.equal(isNativeSlashCommand('/path/to/file.ts'), false);
    assert.equal(isNativeSlashCommand('/tmp/test'), false);
    assert.equal(isNativeSlashCommand('/var/log/app.log'), false);
    assert.equal(isNativeSlashCommand('  /home/dev/workspace/index.ts'), false);
    assert.equal(isNativeSlashCommand('//comment'), false);
    assert.equal(isNativeSlashCommand('/'), false);
    assert.equal(isNativeSlashCommand('/ space'), false);
    assert.equal(isNativeSlashCommand('hello /compact'), false);
    assert.equal(isNativeSlashCommand(''), false);
  });

  it('escapeAgyContextSlashCommands escapes native slash command lines while preserving absolute paths', () => {
    const input = [
      '/compact',
      '  /plan run checks',
      '\t/goal hidden',
      '/var/log/app.log',
      '  /home/dev/file.ts',
      '/tmp/test',
      '//comment line',
      'Check /opt/demo/plan and https://example.com/plan and `/compact`',
    ].join('\n');

    const expected = [
      '/\u200bcompact',
      '  /\u200bplan run checks',
      '\t/\u200bgoal hidden',
      '/var/log/app.log',
      '  /home/dev/file.ts',
      '/tmp/test',
      '//comment line',
      'Check /opt/demo/plan and https://example.com/plan and `/compact`',
    ].join('\n');

    assert.equal(escapeAgyContextSlashCommands(input), expected);
  });
});

describe('P1: AGY 30 MiB inline media cap and buildAcpPromptBlocks', () => {
  it('estimates base64 decoded byte lengths accurately', () => {
    assert.equal(ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES, 30 * 1024 * 1024);
    assert.equal(estimateBase64DecodedBytes(''), 0);
    assert.equal(estimateBase64DecodedBytes('   \n  '), 0);
    assert.equal(estimateBase64DecodedBytes(Buffer.from('a').toString('base64')), 1);
    assert.equal(estimateBase64DecodedBytes(Buffer.from('ab').toString('base64')), 2);
    assert.equal(estimateBase64DecodedBytes(Buffer.from('abc').toString('base64')), 3);
    assert.equal(estimateBase64DecodedBytes(`  ${Buffer.alloc(1024).toString('base64')}\n`), 1024);
    assert.equal(estimateBase64DecodedBytes(makeFakeBase64OfDecodedBytes(10 * 1024 * 1024)), 10 * 1024 * 1024);
  });

  it('caps inline image blocks at budget and emits concise overflow notices', () => {
    const mib = 1024 * 1024;
    const attachments: ImageAttachment[] = [
      { id: 'img-1', name: 'chart.png', mimeType: 'image/png', dataBase64: makeFakeBase64OfDecodedBytes(20 * mib) },
      { id: 'img-2', name: 'huge.png', mimeType: 'image/png', dataBase64: makeFakeBase64OfDecodedBytes(15 * mib) },
      { id: 'img-3', mimeType: 'image/jpeg', dataBase64: makeFakeBase64OfDecodedBytes(11 * mib) },
    ];

    const res = applyAntigravityInlineMediaCap(attachments);
    assert.equal(res.imageBlocks.length, 1);
    assert.equal(res.imageBlocks[0]?.type, 'image');
    assert.equal(res.imageBlocks[0]?.mimeType, 'image/png');
    assert.deepEqual(res.overflowNotices, [
      '[Inline media omitted (Antigravity 30 MiB budget exceeded): huge.png (15.0 MiB)]',
      '[Inline media omitted (Antigravity 30 MiB budget exceeded): image/jpeg (11.0 MiB)]',
    ]);

    // Exact budget boundary is permitted.
    const exactFit = applyAntigravityInlineMediaCap(
      [{ id: 'exact', name: 'exact.png', mimeType: 'image/png', dataBase64: makeFakeBase64OfDecodedBytes(1024) }],
      1024,
    );
    assert.equal(exactFit.imageBlocks.length, 1);
    assert.deepEqual(exactFit.overflowNotices, []);
  });

  it('buildAcpPromptBlocks places overflow notices as a separated text block before image blocks', () => {
    const mib = 1024 * 1024;
    const attachments: ImageAttachment[] = [
      { id: 'fit', name: 'ok.png', mimeType: 'image/png', dataBase64: makeFakeBase64OfDecodedBytes(16 * mib) },
      { id: 'over', name: 'oversize.webp', mimeType: 'image/webp', dataBase64: makeFakeBase64OfDecodedBytes(16 * mib) },
    ];

    const blocks = buildAcpPromptBlocks('Describe the attached image', attachments);
    assert.equal(blocks.length, 3);
    assert.deepEqual(blocks[0], { type: 'text', text: 'Describe the attached image\n\n' });
    assert.deepEqual(blocks[1], {
      type: 'text',
      text: '[Inline media omitted (Antigravity 30 MiB budget exceeded): oversize.webp (16.0 MiB)]',
    });
    assert.equal(blocks[2]?.type, 'image');
    assert.equal(blocks[2]?.mimeType, 'image/png');
  });
});

describe('P1: AGY_CLI_DISABLE_AUTO_UPDATE spawn env default & precedence', () => {
  it('defaults AGY_CLI_DISABLE_AUTO_UPDATE to true and honors process.env, request.env, and request.extraEnv', () => {
    const key = 'AGY_CLI_DISABLE_AUTO_UPDATE';
    const prev = process.env[key];
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-agy', harness: 'agy' });
    const baseReq = { artifact, cwd: '/tmp/ws' };
    try {
      delete process.env[key];
      assert.equal(buildAgySpawnEnv(baseReq)?.[key], 'true');

      process.env[key] = 'false';
      assert.equal(buildAgySpawnEnv(baseReq)?.[key], 'false');

      assert.equal(buildAgySpawnEnv({ ...baseReq, env: { [key]: '0' } })?.[key], '0');
      assert.equal(buildAgySpawnEnv({ ...baseReq, env: { [key]: '0' }, extraEnv: { [key]: '1' } })?.[key], '1');
    } finally {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
});

describe('P2: AGY disk-full exit diagnosis (PROVIDER_STORAGE_FULL)', () => {
  it('diagnoseAgyExitStorageFull matches storage-full stderr on non-zero/signal exit and ignores clean exit', () => {
    const expected = {
      code: 'PROVIDER_STORAGE_FULL',
      message: 'Antigravity CLI exited because disk/storage is full (no space left on device).',
    };
    assert.deepEqual(diagnoseAgyExitStorageFull('fatal: ENOSPC: no space left on device', 2), expected);
    assert.deepEqual(diagnoseAgyExitStorageFull('sqlite3: database or disk is full (code 13)', null), expected);
    assert.deepEqual(diagnoseAgyExitStorageFull('IO Error: No Space Left On Device', 1), expected);

    assert.equal(diagnoseAgyExitStorageFull('ENOSPC: no space left on device', 0), null);
    assert.equal(diagnoseAgyExitStorageFull('segmentation fault', 2), null);
    assert.equal(diagnoseAgyExitStorageFull('', 2), null);
  });

  it('AgySessionHandle fails active turn with PROVIDER_STORAGE_FULL when ACP process exits with disk-full stderr', async () => {
    let promptAttempt = 0;
    const factory: AcpTransportFactory = async () =>
      ({
        request: async <T>(method: string): Promise<T> => {
          if (method === 'initialize') return { protocolVersion: 1 } as T;
          if (method === 'session/new') return { sessionId: 'ext-storage-full' } as T;
          if (method === 'session/prompt') {
            promptAttempt += 1;
            if (promptAttempt === 1) {
              throw Object.assign(
                new Error('ACP process exited (code=2, signal=null) | stderr: fatal: SQLITE_FULL: database or disk is full'),
                { exitCode: 2, exitSignal: null },
              );
            }
            throw Object.assign(
              new Error('ACP process exited (code=1, signal=null) | stderr: unexpected crash'),
              { exitCode: 1, exitSignal: null },
            );
          }
          return {} as T;
        },
        notify: async () => {},
        onNotification: () => () => {},
        onServerRequest: () => {},
        close: async () => {},
      }) satisfies AcpTransport;

    const adapter = new AgyHarnessAdapter({ transportFactory: factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-agy', harness: 'agy' });
    const handle = await adapter.openSession({ artifact, cwd: process.cwd() });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    await assert.rejects(
      () => handle.sendPrompt({ turnId: 't-disk-full', text: 'hello' }),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, 'PROVIDER_STORAGE_FULL');
        assert.match(err.message, /disk\/storage is full/i);
        return true;
      },
    );

    const turnErr = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.ok(turnErr);
    assert.equal(turnErr.code, 'PROVIDER_STORAGE_FULL');
    assert.equal(turnErr.message, 'Antigravity CLI exited because disk/storage is full (no space left on device).');

    // Non-storage exit error still uses default PROMPT_FAILED code.
    const handle2 = await adapter.openSession({ artifact, cwd: process.cwd() });
    cleanupQueue.push(() => handle2.close());
    const events2: NormalizedTurnEvent[] = [];
    handle2.subscribe((ev) => events2.push(ev));

    await assert.rejects(() => handle2.sendPrompt({ turnId: 't-other-crash', text: 'hello' }), /unexpected crash/);
    const turnErr2 = events2.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.equal(turnErr2?.code, 'PROMPT_FAILED');
  });
});

describe('P2: isClaudeStreamInterruptedError and mcp-needs-auth-cache.json cleanup', () => {
  it('detects Claude mid-response stream interruption messages accurately', () => {
    assert.equal(isClaudeStreamInterruptedError('API Error: Server error mid-response'), true);
    assert.equal(isClaudeStreamInterruptedError('API Error: Connection closed mid-response (req_123)'), true);
    assert.equal(isClaudeStreamInterruptedError('Server error mid-response. Please retry.'), true);
    assert.equal(isClaudeStreamInterruptedError('Connection closed mid-response.'), true);

    assert.equal(isClaudeStreamInterruptedError('API Error: Rate limit exceeded'), false);
    assert.equal(isClaudeStreamInterruptedError('Connection closed cleanly'), false);
    assert.equal(isClaudeStreamInterruptedError(''), false);
  });

  it('clearClaudeMcpNeedsAuthCache removes matching top-level and nested .servers entries atomically', () => {
    const configDir = createTempDir('mb-cc-auth-cache-');
    const cachePath = path.join(configDir, 'mcp-needs-auth-cache.json');

    // Missing file returns false cleanly.
    assert.equal(clearClaudeMcpNeedsAuthCache(configDir, ['mbot-runtime']), false);
    assert.equal(clearClaudeMcpNeedsAuthCache('   ', ['mbot-runtime']), false);
    assert.equal(clearClaudeMcpNeedsAuthCache(configDir, []), false);

    // Populated cache with both top-level and nested `.servers` entries.
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        'mbot-runtime': { needsAuth: true, timestamp: 100 },
        unrelated_top: { needsAuth: true },
        servers: {
          context7: { needsAuth: true },
          keep_me: { needsAuth: true },
        },
      }),
      'utf8',
    );

    assert.equal(clearClaudeMcpNeedsAuthCache(configDir, ['mbot-runtime', 'context7']), true);
    const after = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(after, {
      unrelated_top: { needsAuth: true },
      servers: {
        keep_me: { needsAuth: true },
      },
    });
    // Ensure no leftover temp files remain.
    assert.deepEqual(fs.readdirSync(configDir), ['mcp-needs-auth-cache.json']);

    // Second call with no remaining matches returns false.
    assert.equal(clearClaudeMcpNeedsAuthCache(configDir, ['mbot-runtime', 'context7']), false);

    // Corrupt JSON fails closed returning false without throwing.
    fs.writeFileSync(cachePath, '{not valid json', 'utf8');
    assert.equal(clearClaudeMcpNeedsAuthCache(configDir, ['mbot-runtime']), false);
  });

  it('ClaudeCodeHarnessAdapter.openSession clears stale mcp-needs-auth-cache entries before launching transport', async () => {
    const configDir = createTempDir('mb-cc-adapter-cache-');
    const cachePath = path.join(configDir, 'mcp-needs-auth-cache.json');
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        'mbot-runtime': { needsAuth: true },
        unrelated_srv: { needsAuth: true },
        servers: {
          citation_index: { needsAuth: true },
          preserved_srv: { needsAuth: true },
        },
      }),
      'utf8',
    );

    let cacheSnapshotAtLaunch: Record<string, unknown> | undefined;
    const mockMcpManager: McpLifecycleManager = {
      async preparePartnerSession(snapshot): Promise<PreparedMcpGatewaySession> {
        return {
          partnerId: snapshot.partnerId,
          activeBindings: [
            {
              name: 'mbot-runtime',
              transport: 'http',
              effectiveSpec: { type: 'http', url: 'http://127.0.0.1:4100/mcp', warmup: false },
              warmedUp: true,
              fallbackUsed: false,
            },
            {
              name: 'citation_index',
              transport: 'http',
              effectiveSpec: { type: 'http', url: 'http://127.0.0.1:4101/mcp', warmup: false },
              warmedUp: true,
              fallbackUsed: false,
            },
          ],
          blockedServers: [],
          dispose: async () => {},
        };
      },
    };

    const transportFactory: ClaudeStreamTransportFactory = async () => {
      cacheSnapshotAtLaunch = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, unknown>;
      return {
        pid: 12345,
        send: async () => {},
        onFrame: () => () => {},
        onClose: () => () => {},
        close: async () => {},
      } satisfies ClaudeStreamTransport;
    };

    const adapter = new ClaudeCodeHarnessAdapter({
      mcpLifecycleManager: mockMcpManager,
      transportFactory,
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-claude', harness: 'claude-code' });
    const handle = await adapter.openSession({
      artifact,
      cwd: process.cwd(),
      env: { CLAUDE_CONFIG_DIR: configDir },
    });
    await handle.close();

    assert.deepEqual(cacheSnapshotAtLaunch, {
      unrelated_srv: { needsAuth: true },
      servers: {
        preserved_srv: { needsAuth: true },
      },
    });
  });
});
