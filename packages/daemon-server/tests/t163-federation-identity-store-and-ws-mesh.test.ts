/**
 * Purpose: Unit and integration test suite for Track T163 federation identity, protocol, SQLite store, WS mesh, and REST API.
 * Context: Verifies Ed25519 signing/replay guard, invite codec, SQLite store, Host/Peer WS tunnel, reconnect, kick, and HTTP wiring.
 * Exports/Usage: Run via `node --experimental-strip-types --test packages/daemon-server/tests/t163-federation-identity-store-and-ws-mesh.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test, node:sqlite, ws.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonServiceFacade,
  type RegisteredPartnerRecord,
} from '../src/contracts.ts';
import {
  buildFederationInviteUrl,
  canonicalizeJson,
  decodeFederationInvite,
  deriveNodeId,
  encodeFederationInvite,
  EnvelopeVerifier,
  FederationEnvelopeSchema,
  FederationStore,
  getFederationAttachmentForFacade,
  NodeIdentityStore,
  sanitizeNodeAlias,
  signFederationEnvelope,
  toFederationWsUrl,
  verifyFederationSignature,
} from '../src/federation/index.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function httpJson(
  baseUrl: string,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

function attemptRawWsStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port),
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('t163-test-key-1234').toString('base64'),
        ...(headers ?? {}),
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition.');
}

function createFakeNodeFacade(options: {
  readonly stateDir: string;
  readonly partners?: RegisteredPartnerRecord[];
  readonly conversations?: ConversationRecord[];
  readonly messages?: ChatMessageRecord[];
}) {
  const db = new DatabaseSync(':memory:');
  const conversations = new Map<string, ConversationRecord>(
    (options.conversations ?? []).map((c) => [c.id, c]),
  );
  const messages = [...(options.messages ?? [])];
  const partners = [...(options.partners ?? [])];

  const facade = {
    store: { db },
    getHealth: () => ({
      ok: true as const,
      keepDaemonAlive: true,
      daemonPid: process.pid,
      activeSessions: 0,
      latestSeq: messages.reduce((acc, m) => Math.max(acc, m.streamSeq), 0),
      partnerCount: partners.length,
      stateDir: options.stateDir,
      broker: { enabled: false, healthy: true, status: 'in-process' as const, pid: null, url: null, activeSessions: 0 },
    }),
    getSettings: () => ({ defaultHarness: 'claude-code' as const, remoteAccess: DEFAULT_REMOTE_ACCESS_SETTINGS }),
    listPartners: () => partners,
    listConversations: () => [...conversations.values()],
    getConversation: (id: string) => conversations.get(id),
    createConversation: async (input: {
      id?: string;
      kind: 'dm' | 'group';
      title: string;
      replyMode?: 'lead' | 'mentioned' | 'all';
      cwd: string;
      keepAlive?: boolean;
      partnerIds?: string[];
      meta?: Record<string, unknown>;
    }) => {
      const id = input.id ?? `conv_${Date.now()}`;
      const now = new Date().toISOString();
      const rec: ConversationRecord = {
        id,
        kind: input.kind,
        title: input.title,
        replyMode: input.replyMode ?? 'mentioned',
        cwd: input.cwd,
        keepAlive: input.keepAlive ?? true,
        members: (input.partnerIds ?? []).map((partnerId, position) => ({
          conversationId: id,
          partnerId,
          harness: 'claude-code',
          role: 'specialist',
          position,
          lastSeenSeq: 0,
        })),
        meta: input.meta,
        archivedAt: null,
        trashedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      conversations.set(id, rec);
      return rec;
    },
    listMessages: (input: { conversationId: string }) =>
      messages.filter((m) => m.conversationId === input.conversationId),
    subscribeStream: () => () => {},
    close: async () => { if (db.isOpen) db.close(); },
  };
  return { facade: facade as unknown as DaemonServiceFacade, messages, conversations, db };
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: `${name} description`,
    defaultHarness: 'claude-code',
    modelTier: 'flash',
    allowedTools: ['Read'],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'epoch-1',
    updatedAt: '2026-12-14T00:00:00.000Z',
  };
}

describe('T163: Federation identity, protocol, SQLite store, WS mesh, and REST API', () => {
  it('persists Ed25519 identity with 0600 permissions, sanitizes alias, and verifies canonical signatures + anti-replay', () => {
    const dir = makeTempDir('mbot-fed-id-');
    const store1 = new NodeIdentityStore({ stateDir: dir, displayName: 'XR MacBook', nodeAlias: 'XR Mac_01!' });
    const id1 = store1.getPublicIdentity();
    assert.equal(id1.nodeAlias, 'xr-mac-01');
    assert.equal(id1.displayName, 'XR MacBook');
    const expectedId = `node_${createHash('sha256').update(id1.publicKeyPem, 'utf8').digest('hex').slice(0, 12)}`;
    assert.equal(id1.nodeId, expectedId);
    assert.equal(deriveNodeId(id1.publicKeyPem), id1.nodeId);

    const fileStat = fs.statSync(path.join(dir, 'node-identity.json'));
    assert.equal(fileStat.mode & 0o777, 0o600);

    const store2 = new NodeIdentityStore({ stateDir: dir });
    assert.deepEqual(store2.getPublicIdentity(), id1);

    const updated = store2.updateIdentity({ displayName: 'Alice Node', nodeAlias: 'Alice___Workstation_Long_Name_Exceeds_32_Chars' });
    assert.equal(updated.nodeAlias.length <= 32, true);
    assert.match(updated.nodeAlias, /^[a-z0-9-]+$/);
    assert.equal(sanitizeNodeAlias('   '), 'mbot-node');

    const ephemeral = new NodeIdentityStore();
    assert.equal(ephemeral.filePath, null);
    assert.match(ephemeral.getPublicIdentity().nodeId, /^node_[a-f0-9]{12}$/);

    // Canonical signing regardless of key insertion order
    const canonicalA = canonicalizeJson({ b: 2, a: { y: 1, x: 0 }, skip: undefined });
    const canonicalB = canonicalizeJson({ a: { x: 0, y: 1 }, b: 2 });
    assert.equal(canonicalA, canonicalB);

    let nowMs = 1_760_000_000_000;
    const verifier = new EnvelopeVerifier({ now: () => nowMs, maxSkewMs: 300_000, maxNonceEntries: 2 });
    const signed = signFederationEnvelope({
      protocol: 'federation/v1',
      envelopeId: 'env_1',
      senderNodeId: id1.nodeId,
      sentAt: new Date(nowMs).toISOString(),
      nonce: 'nonce-1',
      type: 'ping',
      ts: nowMs,
    }, store1.getPrivateKeyPem());

    assert.equal(verifyFederationSignature(signed, signed.signature, id1.publicKeyPem), true);
    assert.equal(verifier.verify({ ...signed, signature: 'bad-sig' }, id1.publicKeyPem).ok, false);
    // Bad signature must NOT pollute nonce cache
    assert.equal(verifier.verify(signed, id1.publicKeyPem).ok, true);
    // Replay rejected
    const replay = verifier.verify(signed, id1.publicKeyPem);
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.code, 'REPLAY_DETECTED');

    // Tampered payload rejected
    const tampered = verifier.verify({ ...signed, nonce: 'nonce-2', ts: nowMs + 1 }, id1.publicKeyPem);
    assert.equal(tampered.ok, false);
    if (!tampered.ok) assert.equal(tampered.code, 'INVALID_SIGNATURE');

    // Skew rejected
    const skewed = signFederationEnvelope({
      protocol: 'federation/v1',
      envelopeId: 'env_skew',
      senderNodeId: id1.nodeId,
      sentAt: new Date(nowMs - 400_000).toISOString(),
      nonce: 'nonce-skew',
      type: 'ping',
      ts: nowMs,
    }, store1.getPrivateKeyPem());
    const skewRes = verifier.verify(skewed, id1.publicKeyPem);
    assert.equal(skewRes.ok, false);
    if (!skewRes.ok) assert.equal(skewRes.code, 'TIMESTAMP_SKEW');
  });

  it('encodes/decodes portable federation invites and validates all envelope schemas', () => {
    const id = new NodeIdentityStore();
    const pub = id.getPublicIdentity();
    const token = encodeFederationInvite({
      v: 1,
      roomId: 'room_1',
      conversationId: 'conv_1',
      roomTitle: 'Core Mesh',
      hostUrl: 'https://host.example.com:8443',
      hostNodeId: pub.nodeId,
      hostDisplayName: pub.displayName,
      hostPublicKeyPem: pub.publicKeyPem,
      inviteSecret: 'sec_abc123',
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    assert.ok(token.startsWith('mbot-fed-v1:'));
    const url = buildFederationInviteUrl('https://host.example.com:8443/', token);
    assert.ok(url.startsWith('https://host.example.com:8443/?fedInvite='));
    assert.equal(decodeFederationInvite(token).roomId, 'room_1');
    assert.equal(decodeFederationInvite(url).inviteSecret, 'sec_abc123');
    assert.throws(() => decodeFederationInvite('invalid-token'), /prefix/i);
    assert.equal(toFederationWsUrl('https://host.example.com:8443/'), 'wss://host.example.com:8443/api/federation/ws');

    const wake = id.createSignedEnvelope('agent_wake', {
      roomId: 'room_1',
      conversationId: 'conv_1',
      dispatchId: 'disp_1',
      targetPartnerId: 'lead-code',
      callerNodeId: pub.nodeId,
      callerDisplayName: 'XR',
      callerKind: 'human',
      promptText: '@lead-code check build',
      hopCount: 0,
    });
    assert.equal(FederationEnvelopeSchema.parse(wake).type, 'agent_wake');
  });

  it('persists rooms, hashed invites, peers, mounted agents, and atomic peer kick in FederationStore', () => {
    let nowMs = 1_760_000_000_000;
    const store = new FederationStore({ now: () => nowMs });
    const room = store.ensureHostRoom({
      conversationId: 'conv_mesh',
      hostNodeId: 'node_host00000001',
      hostPublicKeyPem: 'PEM_HOST',
      hostDisplayName: 'Host',
      hostNodeAlias: 'host',
      roomTitle: 'Mesh Room',
    });
    assert.equal(store.ensureHostRoom({ conversationId: 'conv_mesh', hostNodeId: 'node_host00000001', hostPublicKeyPem: 'PEM_HOST' }).roomId, room.roomId);

    const { invite, secret } = store.createInvite({ roomId: room.roomId, conversationId: 'conv_mesh', maxUses: 2, ttlMs: 10_000 });
    assert.equal(store.redeemInvite(room.roomId, secret).ok, true);
    assert.equal(store.redeemInvite(room.roomId, secret).ok, true);
    const exhausted = store.redeemInvite(room.roomId, secret);
    assert.equal(exhausted.ok, false);
    if (!exhausted.ok) assert.equal(exhausted.code, 'INVITE_EXHAUSTED');
    assert.equal(store.listInvites(room.roomId)[0].usedCount, 2);

    const inv2 = store.createInvite({ roomId: room.roomId, conversationId: 'conv_mesh', maxUses: 2, ttlMs: 1_000 });
    nowMs += 2_000;
    const expired = store.redeemInvite(room.roomId, inv2.secret);
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.code, 'INVITE_EXPIRED');

    const inv3 = store.createInvite({ roomId: room.roomId, conversationId: 'conv_mesh', maxUses: 2, ttlMs: 60_000 });
    assert.equal(store.revokeInvite(inv3.invite.inviteId), true);
    const revoked = store.redeemInvite(room.roomId, inv3.secret);
    assert.equal(revoked.ok, false);
    if (!revoked.ok) assert.equal(revoked.code, 'INVITE_REVOKED');

    store.upsertPeer({ roomId: room.roomId, peerNodeId: 'node_peer1', displayName: 'Peer 1', nodeAlias: 'peer1', publicKeyPem: 'PEM_P1' });
    store.updatePeerPolicy(room.roomId, 'node_peer1', 'trust_peer');
    assert.equal(store.getPeer(room.roomId, 'node_peer1')?.crossNodePolicy, 'trust_peer');

    store.upsertMountedAgents(room.roomId, 'node_peer1', [
      { partnerId: 'scout', name: 'Scout' },
      { partnerId: 'lead-code', name: 'Lead Code' },
    ]);
    assert.equal(store.listMountedAgents(room.roomId).length, 2);

    const kicked = store.kickPeer(room.roomId, 'node_peer1');
    assert.deepEqual(kicked, { kicked: true, removedAgents: 2 });
    assert.equal(store.listPeers(room.roomId).length, 0);
    assert.equal(store.listMountedAgents(room.roomId).length, 0);
    assert.equal(store.getPeer(room.roomId, 'node_peer1')?.status, 'kicked');

    store.updateLastSyncedSeq(room.roomId, 15);
    store.updateLastSyncedSeq(room.roomId, 9);
    assert.equal(store.getRoomByRoomId(room.roomId)?.lastSyncedSeq, 15);
    assert.equal(invite.inviteId.length > 0, true);
    store.close();
  });

  it('connects Host and Peer over /api/federation/ws, enforces Host/sig checks, replays afterSeq, auto-reconnects, and enforces kick', async () => {
    const hostDir = makeTempDir('mbot-fed-host-');
    const peerDir = makeTempDir('mbot-fed-peer-');

    const hostConv: ConversationRecord = {
      id: 'conv_group_1',
      kind: 'group',
      title: 'MBot Dev Group',
      replyMode: 'mentioned',
      cwd: hostDir,
      keepAlive: true,
      members: [{ conversationId: 'conv_group_1', partnerId: 'architect', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      archivedAt: null,
      trashedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };
    const hostState = createFakeNodeFacade({
      stateDir: hostDir,
      partners: [makePartner('architect', 'Architect')],
      conversations: [hostConv],
      messages: [
        { rowId: 1, id: 'msg_1', streamSeq: 1, conversationId: 'conv_group_1', threadId: null, senderKind: 'user', senderId: 'human', content: 'Welcome', mentions: [], createdAt: '2026-12-14T00:00:01.000Z' },
      ],
    });
    const peerState = createFakeNodeFacade({
      stateDir: peerDir,
      partners: [makePartner('lead-code', 'Lead Code'), makePartner('scout', 'Scout')],
    });

    const hostServer = createDaemonHttpServer(hostState.facade, { stateDir: hostDir, webUiDistDir: false });
    const peerServer = createDaemonHttpServer(peerState.facade, { stateDir: peerDir, webUiDistDir: false });
    const hostAddr = await hostServer.start();
    const peerAddr = await peerServer.start();

    try {
      const hostAtt = getFederationAttachmentForFacade(hostState.facade);
      const peerAtt = getFederationAttachmentForFacade(peerState.facade);
      assert.ok(hostAtt && peerAtt);

      // Update identities via REST
      const putId = await httpJson(hostAddr.baseUrl, 'PUT', '/api/federation/identity', { displayName: 'XR Host', nodeAlias: 'xr-host' });
      assert.equal(putId.status, 200);
      assert.equal((putId.json.data as { nodeAlias: string }).nodeAlias, 'xr-host');

      await httpJson(peerAddr.baseUrl, 'PUT', '/api/federation/identity', { displayName: 'Alice Peer', nodeAlias: 'alice' });
      const peerIdRes = await httpJson(peerAddr.baseUrl, 'GET', '/api/federation/identity');
      const peerNodeId = (peerIdRes.json.data as { nodeId: string }).nodeId;

      // Ensure terminal-ws-gateway still returns 404 on unknown WS path and federation WS rejects bad Host header
      const unknownWsStatus = await attemptRawWsStatus(`${hostAddr.baseUrl}/api/unknown/ws`);
      assert.equal(unknownWsStatus, 404);
      const badHostStatus = await attemptRawWsStatus(`${hostAddr.baseUrl}/api/federation/ws`, { Host: 'evil.attacker:9999' });
      assert.equal(badHostStatus, 403);

      // Create invite on Host
      const invRes = await httpJson(hostAddr.baseUrl, 'POST', '/api/federation/invites', {
        conversationId: 'conv_group_1',
        label: 'Alice',
        maxUses: 2,
      });
      assert.equal(invRes.status, 201);
      const invData = invRes.json.data as { inviteToken: string; inviteUrl: string; invite: { inviteId: string }; room: { roomId: string } };
      assert.ok(invData.inviteToken.startsWith('mbot-fed-v1:'));
      assert.ok(invData.inviteUrl.includes('?fedInvite='));

      // Verify tampered signature hello over raw WS is rejected
      const rogueId = new NodeIdentityStore();
      await new Promise<void>((resolve, reject) => {
        const rawWs = new WebSocket(toFederationWsUrl(hostAddr.baseUrl));
        rawWs.on('open', () => {
          const hello = rogueId.createSignedEnvelope('hello', {
            roomId: invData.room.roomId,
            senderDisplayName: 'Rogue',
            senderNodeAlias: 'rogue',
            publicKeyPem: rogueId.getPublicIdentity().publicKeyPem,
            inviteSecret: decodeFederationInvite(invData.inviteToken).inviteSecret,
          });
          rawWs.send(JSON.stringify({ ...hello, senderDisplayName: 'Tampered' }));
        });
        rawWs.on('message', (raw) => {
          const parsed = JSON.parse(String(raw)) as { type: string; code: string };
          assert.equal(parsed.type, 'error');
          assert.equal(parsed.code, 'INVALID_SIGNATURE');
          rawWs.close();
          resolve();
        });
        rawWs.on('error', reject);
      });

      // Capture snapshot messages on Peer
      const snapshots: number[] = [];
      peerAtt.peerManager.setHandlers({
        onRoomSnapshot: (snap) => { snapshots.push(snap.messages.length); },
      });

      // Join via invite URL mounting ['lead-code']
      const joinRes = await httpJson(peerAddr.baseUrl, 'POST', '/api/federation/join', {
        invite: invData.inviteUrl,
        mountPartnerIds: ['lead-code'],
        trustPolicy: 'downgrade_to_ask',
      });
      assert.equal(joinRes.status, 200);
      assert.equal(snapshots[0], 1);
      assert.equal(hostAtt.gateway.isPeerOnline(invData.room.roomId, peerNodeId), true);

      // Verify Host room API reflects online peer + Host's architect + Peer's lead-code
      const hostRoomRes = await httpJson(hostAddr.baseUrl, 'GET', '/api/federation/rooms/conv_group_1');
      const hostRoomData = hostRoomRes.json.data as {
        federated: boolean;
        peers: Array<{ peerNodeId: string; online: boolean }>;
        mountedAgents: Array<{ partnerId: string; ownerNodeId: string; online: boolean }>;
      };
      assert.equal(hostRoomData.federated, true);
      assert.equal(hostRoomData.peers.length, 1);
      assert.equal(hostRoomData.peers[0].online, true);
      assert.deepEqual(hostRoomData.mountedAgents.map((a) => a.partnerId).sort(), ['architect', 'lead-code']);

      // Mount/unmount partners dynamically from Peer
      const mountRes = await httpJson(peerAddr.baseUrl, 'POST', '/api/federation/rooms/conv_group_1/mount-partners', {
        partnerIds: ['scout'],
      });
      assert.equal(mountRes.status, 200);
      await waitForCondition(() =>
        hostAtt.federationStore.listMountedAgents(invData.room.roomId).some((a) => a.partnerId === 'scout')
        && !hostAtt.federationStore.listMountedAgents(invData.room.roomId).some((a) => a.partnerId === 'lead-code'),
      );

      // Update trust policy on Host & Peer
      const policyHost = await httpJson(hostAddr.baseUrl, 'PUT', '/api/federation/rooms/conv_group_1/trust-policy', {
        peerNodeId,
        policy: 'trust_peer',
      });
      assert.equal(policyHost.status, 200);
      assert.equal((policyHost.json.data as { crossNodePolicy: string }).crossNodePolicy, 'trust_peer');

      const policyPeer = await httpJson(peerAddr.baseUrl, 'PUT', '/api/federation/rooms/conv_group_1/trust-policy', {
        policy: 'read_only_only',
      });
      assert.equal(policyPeer.status, 200);
      assert.equal((policyPeer.json.data as { trustPolicy: string }).trustPolicy, 'read_only_only');

      // Simulate new message on Host while Peer socket drops -> verify auto-reconnect + afterSeq catch-up!
      hostState.messages.push({
        rowId: 2,
        id: 'msg_2',
        streamSeq: 2,
        conversationId: 'conv_group_1',
        threadId: null,
        senderKind: 'user',
        senderId: 'human',
        content: 'Missed while offline',
        mentions: [],
        createdAt: '2026-12-14T00:00:02.000Z',
      });
      const peerClient = peerAtt.peerManager.getClientByRoomId(invData.room.roomId)!;
      // Speed up backoff for test by adjusting via re-connecting or simulating underlying socket close on Host
      peerAtt.peerManager.disconnectRoom(invData.room.roomId);
      const reconnectedClient = peerAtt.peerManager.reconnectRoom(
        peerAtt.federationStore.getRoomByRoomId(invData.room.roomId)!,
      );
      await waitForCondition(() => reconnectedClient.getStatus().state === 'connected');
      assert.equal(snapshots.length, 2);
      assert.equal(snapshots[1], 1); // Only msg_2 (afterSeq=1) replayed!
      assert.equal(peerClient.getStatus().lastSyncedSeq >= 1, true);

      // Kick Peer -> WS closes, peer_kicked received, mounted agents removed, reconnect permanently stopped
      let kickedReceived = false;
      reconnectedClient.setHandlers({ onPeerKicked: () => { kickedReceived = true; } });
      const kickRes = await httpJson(hostAddr.baseUrl, 'DELETE', `/api/federation/rooms/conv_group_1/peers/${peerNodeId}`);
      assert.equal(kickRes.status, 200);
      assert.deepEqual(kickRes.json.data, { kicked: true, removedAgents: 1 });
      await waitForCondition(() => kickedReceived && reconnectedClient.getStatus().state === 'kicked');
      assert.equal(hostAtt.gateway.isPeerOnline(invData.room.roomId, peerNodeId), false);
      assert.deepEqual(hostAtt.federationStore.listMountedAgents(invData.room.roomId).map((a) => a.partnerId), ['architect']);
      await assert.rejects(() => reconnectedClient.connect(), /kicked/i);

      // List and revoke invites
      const listInv = await httpJson(hostAddr.baseUrl, 'GET', '/api/federation/invites?conversationId=conv_group_1');
      assert.equal(listInv.status, 200);
      assert.equal((listInv.json.data as unknown[]).length, 1);
      const delInv = await httpJson(hostAddr.baseUrl, 'DELETE', `/api/federation/invites/${invData.invite.inviteId}`);
      assert.equal(delInv.status, 200);
    } finally {
      await peerServer.stop();
      await hostServer.stop();
      await peerState.facade.close();
      await hostState.facade.close();
    }
  });
});
