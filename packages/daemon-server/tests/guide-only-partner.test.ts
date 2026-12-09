/**
 * Purpose: Unit and daemon integration tests for Track T38 Pillar 1 `guideOnly` partner schema, persistence, and guards.
 * Context: Verifies PartnerManifestSchema, SQLite/registry/CRUD persistence, createConversation, addGroupMember, and group routing skips.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/guide-only-partner.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  PartnerManifestSchema,
  type HarnessAdapter,
  type HarnessId,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  DaemonSqliteStore,
  GroupSettingsError,
  MbotDaemonService,
  type ConversationMemberRecord,
  type RegisteredPartnerRecord,
} from '../src/index.ts';
import {
  assertPartnerSelectableForConversation,
  excludeGuideOnlyTargets,
} from '../src/orchestrator/conversation-runtime-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writePartnerManifest(
  partnersRootDir: string,
  id: string,
  opts?: { name?: string; defaultHarness?: HarnessId; guideOnly?: boolean; mainAgent?: boolean; subagent?: boolean },
): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: opts?.name ?? id,
      description: `Test partner ${id}`,
      defaultHarness: opts?.defaultHarness ?? 'agy',
      modelTier: 'flash',
      ...(opts?.guideOnly !== undefined ? { guideOnly: opts.guideOnly } : {}),
      ...(opts?.mainAgent !== undefined ? { mainAgent: opts.mainAgent } : {}),
      ...(opts?.subagent !== undefined ? { subagent: opts.subagent } : {}),
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createTrackingStubHarness(harness: HarnessId, wokenPartnerIds: string[]): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `stub_${harness}_${request.artifact.partnerId}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let state: 'idle' | 'closed' = 'idle';
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          wokenPartnerIds.push(request.artifact.partnerId);
          const id = turnId ?? `turn_${seq}`;
          const ts = new Date().toISOString();
          for (const listener of listeners) {
            listener({ seq: 1, kind: 'turn_started', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            listener({ seq: 2, kind: 'text_delta', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'ok' } as NormalizedTurnEvent);
            listener({ seq: 3, kind: 'turn_completed', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          }
          return { turnId: id };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() {
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

describe('PartnerManifestSchema & guideOnly helpers', () => {
  it('accepts guideOnly: true and omits cleanly when unspecified', () => {
    const base = {
      id: 'guide-partner',
      name: 'Guide Partner',
      description: 'Reference guide only',
      nativeTools: ['read_file'],
      mcpServers: [],
    };
    const omitted = PartnerManifestSchema.parse(base);
    assert.equal(omitted.guideOnly, undefined);

    const enabled = PartnerManifestSchema.parse({ ...base, guideOnly: true });
    assert.equal(enabled.guideOnly, true);
  });

  it('assertPartnerSelectableForConversation and excludeGuideOnlyTargets enforce guideOnly guards', () => {
    const now = new Date().toISOString();
    const normal: RegisteredPartnerRecord = {
      partnerId: 'alpha',
      name: 'Alpha',
      description: 'Normal partner',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'sha-a',
      updatedAt: now,
    };
    const guide: RegisteredPartnerRecord = {
      ...normal,
      partnerId: 'mtcode-demo',
      name: 'MTcode-demo',
      guideOnly: true,
    };

    assert.doesNotThrow(() => assertPartnerSelectableForConversation(normal));
    assert.throws(
      () => assertPartnerSelectableForConversation(guide),
      (err: unknown) =>
        err instanceof Error &&
        (err as { statusCode?: unknown }).statusCode === 400 &&
        (err as { code?: unknown }).code === 'PARTNER_GUIDE_ONLY',
    );

    const targets: ConversationMemberRecord[] = [
      { conversationId: 'c1', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'c1', partnerId: 'mtcode-demo', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ];
    const filtered = excludeGuideOnlyTargets(targets, new Map([['alpha', normal], ['mtcode-demo', guide]]));
    assert.deepEqual(filtered.targets.map((m) => m.partnerId), ['alpha']);
    assert.deepEqual(filtered.skippedGuideOnly.map((m) => m.partnerId), ['mtcode-demo']);
  });

  it('persists guideOnly in SQLite config_json round-trip', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const now = new Date().toISOString();
    store.upsertPartner({
      partnerId: 'mtcode-demo',
      name: 'MTcode-demo',
      description: 'Guide',
      defaultHarness: 'agy',
      modelTier: 'flash',
      guideOnly: true,
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'sha-mt',
      updatedAt: now,
    });
    const loaded = store.getPartner('mtcode-demo');
    assert.equal(loaded?.guideOnly, true);
  });
});

describe('Track T38 guideOnly backend guards integration', () => {
  it('rejects createConversation and addGroupMember for guideOnly partners and skips legacy guideOnly group members on postMessage', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t38-guide-'));
    tempDirs.push(root);
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writePartnerManifest(partnersRootDir, 'alpha');
    writePartnerManifest(partnersRootDir, 'mtcode-demo', {
      name: 'MTcode-demo',
      guideOnly: true,
      mainAgent: false,
      subagent: false,
    });

    const wokenPartnerIds: string[] = [];
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: {
        agy: createTrackingStubHarness('agy', wokenPartnerIds),
        'claude-code': createTrackingStubHarness('claude-code', wokenPartnerIds),
      },
    });
    cleanups.push(() => service.close({ killSessions: true }));
    await service.reloadPartners();

    const mtcode = service.listPartners().find((p) => p.partnerId === 'mtcode-demo');
    assert.equal(mtcode?.name, 'MTcode-demo');
    assert.equal(mtcode?.guideOnly, true);
    const detail = await service.getPartnerDetail('mtcode-demo');
    assert.equal(detail.manifest.name, 'MTcode-demo');
    assert.equal(detail.manifest.guideOnly, true);
    assert.equal(detail.manifest.mainAgent, false);
    assert.equal(detail.manifest.subagent, false);

    // 1. createConversation (DM & group) rejects guideOnly partner with 400 PARTNER_GUIDE_ONLY
    await assert.rejects(
      () =>
        service.createConversation({
          kind: 'dm',
          title: 'DM with guideOnly',
          cwd: root,
          keepAlive: true,
          members: [{ partnerId: 'mtcode-demo', role: 'lead' }],
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { statusCode?: unknown }).statusCode === 400 &&
        (err as { code?: unknown }).code === 'PARTNER_GUIDE_ONLY',
    );
    await assert.rejects(
      () =>
        service.createConversation({
          kind: 'group',
          title: 'Group with guideOnly',
          cwd: root,
          keepAlive: true,
          members: [
            { partnerId: 'alpha', role: 'lead' },
            { partnerId: 'mtcode-demo', role: 'specialist' },
          ],
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { statusCode?: unknown }).statusCode === 400 &&
        (err as { code?: unknown }).code === 'PARTNER_GUIDE_ONLY',
    );

    // 2. GroupSettingsService.addGroupMember rejects guideOnly with 400 PARTNER_GUIDE_ONLY
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Normal Group',
      replyMode: 'all',
      cwd: root,
      keepAlive: true,
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    await assert.rejects(
      () => service.groupSettings!.addGroupMember(conv.id, { partnerId: 'mtcode-demo' }),
      (err: unknown) =>
        err instanceof GroupSettingsError && err.status === 400 && err.code === 'PARTNER_GUIDE_ONLY',
    );

    // 3. Legacy group containing a guideOnly member silently skips it on postMessage (even when replyMode='all' and @mentioned)
    const now = new Date().toISOString();
    service.store.createConversation({
      id: 'legacy-grp-guide',
      kind: 'group',
      title: 'Legacy Group',
      replyMode: 'all',
      cwd: root,
      keepAlive: true,
      members: [
        { conversationId: 'legacy-grp-guide', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'legacy-grp-guide', partnerId: 'mtcode-demo', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });

    // 3a. Legacy group: mentioning @mtcode-demo never wakes mtcode-demo (nor includes mtcode-demo in dispatches)
    const mentionOnlyRes = await service.postMessage({
      conversationId: 'legacy-grp-guide',
      content: 'Hello team and @mtcode-demo, please check this.',
    });
    assert.deepEqual(
      mentionOnlyRes.dispatches.map((d) => ({ partnerId: d.partnerId, action: d.action })),
      [{ partnerId: 'alpha', action: 'skipped' }],
    );
    assert.deepEqual(wokenPartnerIds, []);

    // 3b. Legacy group with replyMode='all': wakes alpha and silently skips mtcode-demo
    const broadcastRes = await service.postMessage({
      conversationId: 'legacy-grp-guide',
      content: 'Hello everyone, please review.',
    });
    assert.deepEqual(
      broadcastRes.dispatches.map((d) => d.partnerId),
      ['alpha'],
    );
    assert.notEqual(broadcastRes.dispatches[0]?.action, 'skipped');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(wokenPartnerIds, ['alpha']);
  });
});
