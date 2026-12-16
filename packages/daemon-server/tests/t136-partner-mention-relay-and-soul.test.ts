/**
 * Purpose: Unit & dual-partner integration tests for Track T136 (partner-to-partner @mention wake relay, anti-loop maxHops, and generic lead SOUL.md).
 * Context: Verifies that group lead @partnerId / @displayName mentions wake teammates, code/backticks are ignored, self-mentions & ping-pong loops are blocked,
 *          and lead-orchestrator SOUL.md contains generic peer-collaboration guidance with zero hardcoded peer names.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t136-partner-mention-relay-and-soul.test.ts` and `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:test, @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import {
  extractMemberPartnerMentions,
  resolveEffectivePostMessageMentions,
} from '../src/orchestrator/mention-parser.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  assert.ok(predicate(), 'Timed out waiting for async partner mention relay condition');
}

interface RecordedPrompt {
  readonly partnerId: string;
  readonly text: string;
}

function createScriptedAdapter(
  onPrompt: (partnerId: string, prompt: string, callIndex: number) => string,
  recorded: RecordedPrompt[],
): HarnessAdapter {
  const callCounts = new Map<string, number>();
  let sessionSeq = 0;
  return {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const partnerId = request.artifact.partnerId;
      const sessionId = request.daemonSessionId ?? `inproc-agy-${++sessionSeq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const emit = (partial: Record<string, unknown>): void => {
        const ev = { ...partial, seq: ++seq, sessionId, partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(ev);
      };
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async sendPrompt(input): Promise<{ turnId: string }> {
          const count = (callCounts.get(partnerId) ?? 0) + 1;
          callCounts.set(partnerId, count);
          const turnId = input.turnId ?? `turn-${partnerId}-${count}`;
          recorded.push({ partnerId, text: input.text });
          state = 'running';
          activeTurnId = turnId;
          const reply = onPrompt(partnerId, input.text, count);
          queueMicrotask(() => {
            emit({ kind: 'turn_started', turnId, promptText: input.text });
            emit({ kind: 'text_delta', turnId, delta: reply });
            state = 'idle';
            activeTurnId = undefined;
            emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 32 } });
          });
          return { turnId };
        },
        async steer(): Promise<{ outcome: 'fallback_queued'; reason: 'STEER_UNSUPPORTED' }> {
          return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
        },
        async respondPermission(): Promise<void> {},
        async updateSessionConfig(): Promise<void> {},
        async abort(): Promise<void> {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close(): Promise<void> {
          state = 'closed';
          activeTurnId = undefined;
          listeners.clear();
        },
      };
    },
  };
}

function createTempDualPartnerCoordinator(
  t: { after: (fn: () => Promise<void> | void) => void },
  onPrompt: (partnerId: string, prompt: string, callIndex: number) => string,
  maxHops?: number,
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t136-'));
  const partnersRootDir = path.join(tmpDir, 'partners');
  const writePartner = (id: string, name: string) => {
    const dir = path.join(partnersRootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ id, name, description: `${name} partner`, defaultHarness: 'agy', modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [] }),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${name}\nCollaborate cleanly.\n`, 'utf8');
  };
  writePartner('lead-alpha', 'Lead Alpha');
  writePartner('peer-beta', 'Peer Beta');

  const store = new DaemonSqliteStore(path.join(tmpDir, 'daemon.sqlite'));
  const recorded: RecordedPrompt[] = [];
  const adapter = createScriptedAdapter(onPrompt, recorded);
  const coordinator = new ConversationCoordinator({
    store,
    workspaceRoot: tmpDir,
    partnerMentionMaxHops: maxHops,
    poolConfig: {
      partnersRootDir,
      stateDir: path.join(tmpDir, 'state'),
      workspaceRoot: tmpDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter },
    },
  });

  t.after(async () => {
    await coordinator.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { coordinator, store, recorded, tmpDir };
}

describe('T136-1: Mention parser partner ID + display name matching (code/backtick safe)', () => {
  it('matches partner IDs and ASCII/CJK display names while ignoring code blocks, inline backticks, and emails', () => {
    const candidates = [
      { partnerId: 'lead-alpha', name: 'Lead Alpha' },
      { partnerId: 'peer-beta', name: 'Peer Beta' },
      { partnerId: 'dispatch-steward', name: '调度管家' },
    ];
    const text = [
      'Inline `@peer-beta` and ``@Peer Beta`` must be ignored.',
      '```ts',
      '@peer-beta @调度管家',
      '```',
      'Email ops@peer-beta.io should be ignored.',
      'Please verify @Peer Beta and @调度管家, then ping @lead-alpha.',
    ].join('\n');

    assert.deepEqual(extractMemberPartnerMentions(text, candidates), [
      'peer-beta',
      'dispatch-steward',
      'lead-alpha',
    ]);

    assert.deepEqual(
      resolveEffectivePostMessageMentions('Ask @Peer Beta and @调度管家', undefined, candidates),
      ['peer-beta', 'dispatch-steward', 'peer'],
    );
  });
});

describe('T136-2: Live dual-partner group @mention wakeup & anti-loop protection', () => {
  it('wakes specialist peer when group lead outputs @partnerId or @displayName in reply prose', async (t) => {
    const { coordinator, recorded, tmpDir } = createTempDualPartnerCoordinator(t, (partnerId, _prompt, callIndex) => {
      if (partnerId === 'lead-alpha' && callIndex === 1) {
        return '@peer-beta connectivity check: please reply with PONG.';
      }
      if (partnerId === 'lead-alpha' && callIndex === 2) {
        return 'Handing off to @Peer Beta by display name.';
      }
      return 'PONG from peer-beta.';
    });

    await coordinator.reloadPartners();
    const conv = await coordinator.createConversation({
      kind: 'group',
      title: 'Dual Partner Routing Test',
      cwd: tmpDir,
      replyMode: 'lead',
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });

    await coordinator.postMessage({ conversationId: conv.id, content: 'Start connectivity test' });
    await waitFor(() => recorded.filter((r) => r.partnerId === 'peer-beta').length >= 1);
    assert.match(recorded.find((r) => r.partnerId === 'peer-beta')!.text, /\[Group @mention from @lead-alpha/);
    assert.match(recorded.find((r) => r.partnerId === 'peer-beta')!.text, /connectivity check/);

    // Display name mention in second user turn
    await coordinator.postMessage({ conversationId: conv.id, content: 'Now test display name mention' });
    await waitFor(() => recorded.filter((r) => r.partnerId === 'peer-beta').length >= 2);
    assert.match(recorded.filter((r) => r.partnerId === 'peer-beta')[1].text, /Handing off to @Peer Beta/);
  });

  it('ignores code-block / inline-backtick @mentions and blocks self-mentions', async (t) => {
    const { coordinator, recorded, tmpDir } = createTempDualPartnerCoordinator(t, (partnerId) => {
      if (partnerId === 'lead-alpha') {
        return [
          'Self check @lead-alpha should not loop.',
          'Inline mention `@peer-beta` should not wake.',
          '```md',
          '@peer-beta inside fenced code block',
          '```',
        ].join('\n');
      }
      return 'Should never run';
    });

    await coordinator.reloadPartners();
    const conv = await coordinator.createConversation({
      kind: 'group',
      title: 'Guard Test',
      cwd: tmpDir,
      replyMode: 'lead',
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });

    await coordinator.postMessage({ conversationId: conv.id, content: 'Run safety check' });
    await waitFor(() => recorded.filter((r) => r.partnerId === 'lead-alpha').length === 1);
    await sleep(180);
    assert.equal(recorded.filter((r) => r.partnerId === 'lead-alpha').length, 1);
    assert.equal(recorded.filter((r) => r.partnerId === 'peer-beta').length, 0);
  });

  it('allows specialist to @mention lead back and stops ping-pong chains at maxHops, resetting on new user message', async (t) => {
    const { coordinator, recorded, tmpDir } = createTempDualPartnerCoordinator(
      t,
      (partnerId) => (partnerId === 'lead-alpha' ? '@peer-beta ping' : '@lead-alpha pong'),
      2,
    );

    await coordinator.reloadPartners();
    const conv = await coordinator.createConversation({
      kind: 'group',
      title: 'Ping Pong Guard',
      cwd: tmpDir,
      replyMode: 'lead',
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });

    // User -> lead (hop 0) -> peer (hop 1) -> lead (hop 2) -> blocked at hop 3!
    await coordinator.postMessage({ conversationId: conv.id, content: 'Begin ping-pong' });
    await waitFor(
      () => recorded.filter((r) => r.partnerId === 'lead-alpha').length === 2
        && recorded.filter((r) => r.partnerId === 'peer-beta').length === 1,
    );
    await sleep(180);
    assert.equal(recorded.filter((r) => r.partnerId === 'lead-alpha').length, 2);
    assert.equal(recorded.filter((r) => r.partnerId === 'peer-beta').length, 1);

    // Fresh user message resets hop counter so lead -> peer works again
    await coordinator.postMessage({ conversationId: conv.id, content: 'Fresh human turn' });
    await waitFor(
      () => recorded.filter((r) => r.partnerId === 'lead-alpha').length === 4
        && recorded.filter((r) => r.partnerId === 'peer-beta').length === 2,
    );
    await sleep(180);
    assert.equal(recorded.filter((r) => r.partnerId === 'lead-alpha').length, 4);
    assert.equal(recorded.filter((r) => r.partnerId === 'peer-beta').length, 2);
  });
});

describe('T136-3: Generic lead-orchestrator SOUL.md collaboration rule hygiene', () => {
  it('syncs bundled and workspace SOUL.md with generic <group_roster> delegation, D11 pure en-US, and zero hardcoded peer names', () => {
    const bundledPath = path.join(REPO_ROOT, 'packages/daemon-server/bundled-partners/lead-orchestrator/SOUL.md');
    const workspacePath = path.join(REPO_ROOT, '.mbot/partners/lead-orchestrator/SOUL.md');
    const bundled = fs.readFileSync(bundledPath, 'utf8');
    if (fs.existsSync(workspacePath)) {
      assert.equal(bundled, fs.readFileSync(workspacePath, 'utf8'), 'Bundled and .mbot lead-orchestrator SOUL.md must stay identical');
    }
    assert.equal(/[\u4e00-\u9fff]/.test(bundled), false, 'SOUL.md must remain D11 pure en-US');
    assert.equal(bundled.includes('/Users/'), false, 'SOUL.md must remain D7 clean');
    assert.equal(/tunnelflow/i.test(bundled), false, 'SOUL.md must never hardcode specific peer names');
    assert.match(bundled, /<group_roster>/);
    assert.match(bundled, /@<partnerId>/);
    assert.match(bundled, /tools\.dispatch_job/);
  });
});
