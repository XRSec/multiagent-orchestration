/**
 * Purpose: Unit, HTTP-client/store, React SSR, CSS-token, and structural budget tests for Track T166 (A-117).
 * Context: Verifies federationClient, federationStore, federatedMentionHelpers, FederationGroupSection, JoinFederatedGroupDialog, MessageBubble, InlinePermissionBar, GroupSettingsDrawer, and GroupChatsSection.
 * Exports/Usage: Executed via `node --experimental-strip-types --test packages/web-ui/tests/t166-federated-group-ui-and-mentions.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:module, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  createFederationInvite,
  getFederatedRoomState,
  getFederationIdentity,
  joinFederatedRoom,
  listFederationInvites,
  mountFederatedPartners,
  removeFederatedPeer,
  resolveJoinedConversationId,
  revokeFederationInvite,
  updateFederatedTrustPolicy,
  updateFederationIdentity,
  type FederationRoomState,
} from '../src/api/federationClient.ts';
import {
  extractCrossNodePermissionTrigger,
  extractFederatedMentionsFromText,
  extractFederatedMessageBadge,
  mergeFederatedMentionCandidates,
} from '../src/features/federation/federatedMentionHelpers.ts';
import { createFederationStore, federationStore } from '../src/features/federation/federationStore.ts';
import type { ChatMessageRecord, ConversationRecord, PermissionTicketRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId, name, description: `${name} desc`, defaultHarness: 'agy', modelTier: 'flash',
    allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-14T10:00:00Z',
  };
}

function makeGroupConv(id = 'conv_fed_1'): ConversationRecord {
  return {
    id, kind: 'group', title: '跨机测试群', replyMode: 'mentioned', cwd: '/tmp/ws', keepAlive: true,
    members: [{ conversationId: id, partnerId: 'lead-code', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-14T09:00:00Z', updatedAt: '2026-12-14T10:00:00Z',
  };
}

function makeMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 1, id: 'msg_1', streamSeq: 1, conversationId: 'conv_fed_1', threadId: null,
    senderKind: 'partner', senderId: 'lead-code', content: 'Hello mesh', mentions: [],
    createdAt: '2026-12-14T10:00:00Z', ...overrides,
  };
}

function makeTicket(overrides: Partial<PermissionTicketRecord> & { meta?: unknown } = {}): PermissionTicketRecord {
  return {
    requestId: 'req_1', daemonSessionId: 'sess_1', conversationId: 'conv_fed_1', threadId: null,
    partnerId: 'lead-code', toolName: 'run_command', summary: 'Run npm test',
    options: [{ optionId: 'allow', name: '允许' }], status: 'pending', createdAt: '2026-12-14T10:00:00Z',
    ...overrides,
  };
}

function startFederationMockServer() {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : null;
      const reqUrl = req.url ?? '/';
      requests.push({ method: req.method ?? 'GET', url: reqUrl, body: parsedBody });
      res.setHeader('Content-Type', 'application/json');

      const pathname = new URL(reqUrl, 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && pathname === '/api/federation/identity') {
        res.end(JSON.stringify({ ok: true, data: { nodeId: 'node_host123', displayName: 'Host Mac', nodeAlias: 'host', publicKeyPem: 'PEM', createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z' } }));
        return;
      }
      if (req.method === 'PUT' && pathname === '/api/federation/identity') {
        const b = parsedBody as { displayName?: string; nodeAlias?: string };
        res.end(JSON.stringify({ ok: true, data: { nodeId: 'node_host123', displayName: b.displayName ?? 'Host Mac', nodeAlias: b.nodeAlias ?? 'host', publicKeyPem: 'PEM', createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T01:00:00Z' } }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/federation/invites') {
        res.statusCode = 201;
        res.end(JSON.stringify({
          ok: true,
          data: {
            invite: { inviteId: 'inv_1', roomId: 'room_1', conversationId: 'conv_fed_1', label: null, maxUses: 5, usedCount: 0, createdAt: '2026-12-14T00:00:00Z', expiresAt: '2026-12-21T00:00:00Z', revokedAt: null, lastUsedAt: null },
            inviteToken: 'mbot-fed-v1:abc123',
            inviteUrl: 'https://host.test/?fedInvite=mbot-fed-v1%3Aabc123',
            room: { roomId: 'room_1', conversationId: 'conv_fed_1', role: 'host', hostNodeId: 'node_host123', hostBaseUrl: null, hostPublicKeyPem: 'PEM', hostDisplayName: 'Host Mac', hostNodeAlias: 'host', roomTitle: '跨机测试群', trustPolicy: 'downgrade_to_ask', lastSyncedSeq: 1, createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z' },
          },
        }));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/federation/invites') {
        res.end(JSON.stringify({ ok: true, data: [{ inviteId: 'inv_1', roomId: 'room_1', conversationId: 'conv_fed_1', label: null, maxUses: 5, usedCount: 0, createdAt: '2026-12-14T00:00:00Z', expiresAt: '2026-12-21T00:00:00Z', revokedAt: null, lastUsedAt: null }] }));
        return;
      }
      if (req.method === 'DELETE' && pathname.startsWith('/api/federation/invites/')) {
        res.end(JSON.stringify({ ok: true, data: { revoked: true, inviteId: pathname.split('/').pop() } }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/federation/join') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            room: { roomId: 'room_1', conversationId: 'conv_fed_1', role: 'peer', hostNodeId: 'node_host123', hostBaseUrl: 'https://host.test', hostPublicKeyPem: 'PEM', hostDisplayName: 'Host Mac', hostNodeAlias: 'host', roomTitle: '跨机测试群', trustPolicy: 'downgrade_to_ask', lastSyncedSeq: 2, createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z' },
            status: { roomId: 'room_1', conversationId: 'conv_fed_1', hostUrl: 'https://host.test', hostNodeId: 'node_host123', state: 'connected', lastSyncedSeq: 2, mountedPartnerIds: ['coder'], lastError: null, peers: [], mountedAgents: [] },
          },
        }));
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/api/federation/rooms/')) {
        res.end(JSON.stringify({
          ok: true,
          data: {
            federated: true,
            room: { roomId: 'room_1', conversationId: 'conv_fed_1', role: 'host', hostNodeId: 'node_host123', hostBaseUrl: null, hostPublicKeyPem: 'PEM', hostDisplayName: 'Host Mac', hostNodeAlias: 'host', roomTitle: '跨机测试群', trustPolicy: 'downgrade_to_ask', lastSyncedSeq: 2, createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z' },
            peers: [{ peerNodeId: 'node_alice999', displayName: 'Alice Mac', nodeAlias: 'alice', crossNodePolicy: 'downgrade_to_ask', status: 'active', online: true, joinedAt: '2026-12-14T00:00:00Z', lastSeenAt: '2026-12-14T00:00:00Z' }],
            mountedAgents: [{ roomId: 'room_1', ownerNodeId: 'node_alice999', ownerNodeAlias: 'alice', partnerId: 'lead-code', partnerName: 'Alice Lead Code', online: true, mountedAt: '2026-12-14T00:00:00Z' }],
            connectionStatus: null,
          },
        }));
        return;
      }
      if (req.method === 'DELETE' && pathname.includes('/peers/')) {
        const peerId = pathname.split('/').pop();
        res.end(JSON.stringify({ ok: true, data: peerId === 'self' ? { left: true, roomId: 'room_1' } : { kicked: true, roomId: 'room_1' } }));
        return;
      }
      if (req.method === 'POST' && pathname.endsWith('/mount-partners')) {
        res.end(JSON.stringify({ ok: true, data: { roomId: 'room_1', mountedAgents: [] } }));
        return;
      }
      if (req.method === 'PUT' && pathname.endsWith('/trust-policy')) {
        res.end(JSON.stringify({ ok: true, data: { updated: true } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });
  });

  return new Promise<{ baseUrl: string; requests: typeof requests; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test('T166.1 federationClient & federationStore wire REST endpoints, payloads, and state transitions', async () => {
  const srv = await startFederationMockServer();
  try {
    const id = await getFederationIdentity({ baseUrl: srv.baseUrl });
    assert.equal(id.nodeId, 'node_host123');
    const updated = await updateFederationIdentity({ displayName: 'XR Node', nodeAlias: 'xr' }, { baseUrl: srv.baseUrl });
    assert.equal(updated.displayName, 'XR Node');

    const inv = await createFederationInvite({ conversationId: 'conv_fed_1', maxUses: 3 }, { baseUrl: srv.baseUrl });
    assert.equal(inv.inviteToken, 'mbot-fed-v1:abc123');
    const list = await listFederationInvites('conv_fed_1', { baseUrl: srv.baseUrl });
    assert.equal(list.length, 1);
    const rev = await revokeFederationInvite('inv_1', { baseUrl: srv.baseUrl });
    assert.equal(rev.revoked, true);

    const joined = await joinFederatedRoom({ inviteToken: 'mbot-fed-v1:abc123', mountPartnerIds: ['coder'], trustPolicy: 'read_only_only' }, { baseUrl: srv.baseUrl });
    assert.equal(resolveJoinedConversationId(joined), 'conv_fed_1');
    assert.equal(resolveJoinedConversationId({ conversationId: 'conv_flat' }), 'conv_flat');

    const room = await getFederatedRoomState('conv_fed_1', { baseUrl: srv.baseUrl });
    assert.equal(room.federated, true);
    await mountFederatedPartners('conv_fed_1', ['coder'], { baseUrl: srv.baseUrl });
    await updateFederatedTrustPolicy('conv_fed_1', { peerNodeId: 'node_alice999', policy: 'trust_peer' }, { baseUrl: srv.baseUrl });
    const kickRes = await removeFederatedPeer('conv_fed_1', 'node_alice999', { baseUrl: srv.baseUrl });
    assert.equal(kickRes.kicked, true);
    const leaveRes = await removeFederatedPeer('conv_fed_1', 'self', { baseUrl: srv.baseUrl });
    assert.equal(leaveRes.left, true);

    const store = createFederationStore({ baseUrl: srv.baseUrl });
    await store.loadIdentity();
    await store.generateInvite('conv_fed_1');
    await store.revokeInvite('conv_fed_1', 'inv_1');
    assert.equal(store.getState().latestInviteByConvId.conv_fed_1?.inviteToken, 'mbot-fed-v1:abc123');
    assert.ok(store.getState().invitesByConvId.conv_fed_1[0]?.revokedAt);
    assert.ok(srv.requests.some((r) => r.method === 'DELETE' && r.url === '/api/federation/rooms/conv_fed_1/peers/self'));
  } finally {
    await srv.close();
  }
});

test('T166.2 mergeFederatedMentionCandidates auto-disambiguates collisions, filters offline agents, and extracts @partner@node', () => {
  const local = [
    { id: 'lead-code', label: 'Lead Code', subtitle: 'Lead · agy' },
    { id: 'designer', label: 'Designer', subtitle: 'agy' },
  ];
  const roomState: FederationRoomState = {
    federated: true,
    room: {
      roomId: 'room_1', conversationId: 'conv_fed_1', role: 'host', hostNodeId: 'node_host', hostBaseUrl: null,
      hostPublicKeyPem: 'PEM', hostDisplayName: 'Host', hostNodeAlias: 'host', roomTitle: 'Mesh',
      trustPolicy: 'downgrade_to_ask', lastSyncedSeq: 1, createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z',
    },
    peers: [
      { peerNodeId: 'node_alice', displayName: 'Alice', nodeAlias: 'alice', crossNodePolicy: 'downgrade_to_ask', status: 'active', online: true, joinedAt: '2026-12-14T00:00:00Z', lastSeenAt: '2026-12-14T00:00:00Z' },
      { peerNodeId: 'node_bob', displayName: 'Bob', nodeAlias: 'bob', crossNodePolicy: 'downgrade_to_ask', status: 'active', online: false, joinedAt: '2026-12-14T00:00:00Z', lastSeenAt: '2026-12-14T00:00:00Z' },
    ],
    mountedAgents: [
      { roomId: 'room_1', ownerNodeId: 'node_host', partnerId: 'lead-code', partnerName: 'Lead Code', online: true, mountedAt: '2026-12-14T00:00:00Z' },
      { roomId: 'room_1', ownerNodeId: 'node_alice', partnerId: 'lead-code', partnerName: 'Alice Lead Code', online: true, mountedAt: '2026-12-14T00:00:00Z' },
      { roomId: 'room_1', ownerNodeId: 'node_alice', partnerId: 'qa-bot', partnerName: 'Alice QA', online: true, mountedAt: '2026-12-14T00:00:00Z' },
      { roomId: 'room_1', ownerNodeId: 'node_alice', partnerId: 'offline-bot', partnerName: 'Offline Bot', online: false, mountedAt: '2026-12-14T00:00:00Z' },
      { roomId: 'room_1', ownerNodeId: 'node_bob', partnerId: 'bob-bot', partnerName: 'Bob Bot', online: true, mountedAt: '2026-12-14T00:00:00Z' },
    ],
    connectionStatus: null,
  };

  const merged = mergeFederatedMentionCandidates(local, roomState, 'node_host', 'host');
  assert.deepEqual(merged.map((c) => c.partnerId), ['lead-code@host', 'designer', 'lead-code@alice', 'qa-bot']);
  assert.equal(merged[0]?.id, 'lead-code@host');
  assert.equal(merged[2]?.id, 'lead-code@alice');
  assert.equal(merged[3]?.nodeAlias, 'alice');
  assert.equal(merged[3]?.isRemote, true);

  const ids = merged.map((c) => c.id);
  const extracted = extractFederatedMentionsFromText('请 @lead-code@alice 和 @qa-bot 看下，忽略 `@lead-code@host`', ids);
  assert.deepEqual(extracted, ['lead-code@alice', 'qa-bot']);
});

test('T166.3 extractFederatedMessageBadge & MessageBubble SSR render remote human and agent pills', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { MessageBubble }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/MessageBubble.tsx'),
  ]);

  const remoteHuman = makeMessage({
    id: 'm_human', senderKind: 'user', senderId: 'human:node_alice', content: 'Hi from Alice',
    meta: { actor: { actorId: 'human:node_alice', actorKind: 'human', nodeId: 'node_alice', displayName: 'Alice', nodeAlias: 'alice', isLocalHost: false } },
  });
  const remoteAgent = makeMessage({
    id: 'm_agent', senderKind: 'partner', senderId: 'qa-bot', content: 'Done on Alice machine',
    meta: {
      actor: { actorId: 'agent:qa-bot@node_alice', actorKind: 'agent', nodeId: 'node_alice', displayName: 'QA Bot', nodeAlias: 'alice', isLocalHost: false },
      federation: { ownerNodeId: 'node_alice', ownerNodeAlias: 'alice', partnerId: 'qa-bot', partnerName: 'QA Bot' },
    },
  });
  const localMsg = makeMessage({
    id: 'm_local', senderKind: 'partner', senderId: 'lead-code', content: 'Local reply',
    meta: { actor: { actorKind: 'agent', isLocalHost: true } },
  });

  assert.equal(extractFederatedMessageBadge(remoteHuman)?.label, '协作者 · Alice');
  assert.equal(extractFederatedMessageBadge(remoteAgent)?.label, 'QA Bot · alice');
  assert.equal(extractFederatedMessageBadge(localMsg), null);

  const humanHtml = renderToStaticMarkup(createElement(MessageBubble, { message: remoteHuman, conversationId: 'conv_fed_1', threadId: null, senderLabel: 'Alice' }));
  assert.match(humanHtml, /data-testid="federated-actor-badge"/);
  assert.match(humanHtml, /协作者 · Alice/);

  const agentHtml = renderToStaticMarkup(createElement(MessageBubble, { message: remoteAgent, conversationId: 'conv_fed_1', threadId: null, senderLabel: 'QA Bot' }));
  assert.match(agentHtml, /data-testid="federated-actor-badge"/);
  assert.match(agentHtml, /QA Bot · alice/);

  const localHtml = renderToStaticMarkup(createElement(MessageBubble, { message: localMsg, conversationId: 'conv_fed_1', threadId: null, senderLabel: 'Lead Code' }));
  assert.equal(localHtml.includes('data-testid="federated-actor-badge"'), false);
});

test('T166.4 extractCrossNodePermissionTrigger & InlinePermissionBar render warning badge for meta & summary triggers', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { InlinePermissionBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/InlinePermissionBar.tsx'),
  ]);

  const metaTicket = makeTicket({
    requestId: 'req_meta', summary: 'Write src/app.ts',
    meta: { crossNodeTrigger: { callerNodeId: 'node_alice', callerDisplayName: 'Alice Mac', callerNodeAlias: 'alice' } },
  });
  const summaryTicket = makeTicket({
    requestId: 'req_summary', summary: '[跨机触发 · 来自 Bob] Execute git status',
  });
  const localTicket = makeTicket({ requestId: 'req_local', summary: 'Local edit' });

  assert.equal(extractCrossNodePermissionTrigger(metaTicket)?.callerDisplayName, 'Alice Mac');
  const parsedSummary = extractCrossNodePermissionTrigger(summaryTicket);
  assert.equal(parsedSummary?.callerDisplayName, 'Bob');
  assert.equal(parsedSummary?.cleanedSummary, 'Execute git status');
  assert.equal(extractCrossNodePermissionTrigger(localTicket), null);

  const metaHtml = renderToStaticMarkup(createElement(InlinePermissionBar, { ticket: metaTicket, partnerName: 'Lead Code' }));
  assert.match(metaHtml, /data-testid="cross-node-permission-badge"/);
  assert.match(metaHtml, /跨机触发 · 来自 Alice Mac/);

  const summaryHtml = renderToStaticMarkup(createElement(InlinePermissionBar, { ticket: summaryTicket, partnerName: 'Lead Code' }));
  assert.match(summaryHtml, /data-testid="cross-node-permission-badge"/);
  assert.match(summaryHtml, /跨机触发 · 来自 Bob/);

  const localHtml = renderToStaticMarkup(createElement(InlinePermissionBar, { ticket: localTicket, partnerName: 'Lead Code' }));
  assert.equal(localHtml.includes('data-testid="cross-node-permission-badge"'), false);
});

test('T166.5 GroupSettingsDrawer mounts FederationGroupSection (Host & Peer views) and GroupChatsSection exposes join button', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupSettingsDrawer }, { GroupChatsSection }, { JoinFederatedGroupDialog }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupSettingsDrawer.tsx'),
    import('../src/features/sidebar/GroupChatsSection.tsx'),
    import('../src/features/federation/JoinFederatedGroupDialog.tsx'),
  ]);

  federationStore.reset();
  const conv = makeGroupConv('conv_fed_drawer');
  const partners = [makePartner('lead-code', 'Lead Code'), makePartner('qa', 'QA')];
  const hostHtml = renderToStaticMarkup(createElement(GroupSettingsDrawer, { open: true, conversation: conv, partners, onClose: () => {} }));
  assert.match(hostHtml, /data-testid="group-settings-federation-section"/);
  assert.match(hostHtml, /data-testid="generate-federation-invite-btn"/);
  assert.match(hostHtml, /data-testid="group-settings-guest-invite-shell"/);

  // Also test Host view with connected peer & Peer view via mock server loaded into federationStore
  const srv = await startFederationMockServer();
  try {
    await federationStore.loadRoom(conv.id, { baseUrl: srv.baseUrl });
    const hostWithPeerHtml = renderToStaticMarkup(createElement(GroupSettingsDrawer, { open: true, conversation: conv, partners, onClose: () => {} }));
    assert.match(hostWithPeerHtml, /data-testid="federation-peer-row-node_alice999"/);
    assert.match(hostWithPeerHtml, /@lead-code@alice/);
    assert.match(hostWithPeerHtml, /data-testid="kick-peer-node_alice999"/);
  } finally {
    await srv.close();
    federationStore.reset();
  }

  // Peer view SSR test via FederationGroupSection with peer room preloaded
  const { FederationGroupSection } = await import('../src/features/federation/FederationGroupSection.tsx');
  const peerSrv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      data: {
        federated: true,
        room: {
          roomId: 'room_peer_1', conversationId: 'conv_peer_1', role: 'peer', hostNodeId: 'node_host',
          hostBaseUrl: 'https://host.test', hostPublicKeyPem: 'PEM', hostDisplayName: 'Host Mac', hostNodeAlias: 'host',
          roomTitle: 'Peer Room', trustPolicy: 'downgrade_to_ask', lastSyncedSeq: 5,
          createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z',
        },
        peers: [],
        mountedAgents: [],
        connectionStatus: {
          roomId: 'room_peer_1', conversationId: 'conv_peer_1', hostUrl: 'https://host.test', hostNodeId: 'node_host',
          state: 'connected', lastSyncedSeq: 5, mountedPartnerIds: ['lead-code'], lastError: null, peers: [], mountedAgents: [],
        },
      },
    }));
  });
  await new Promise<void>((r) => peerSrv.listen(0, '127.0.0.1', r));
  try {
    const port = (peerSrv.address() as AddressInfo).port;
    await federationStore.loadRoom('conv_peer_1', { baseUrl: `http://127.0.0.1:${port}` });
    const peerHtml = renderToStaticMarkup(createElement(FederationGroupSection, { conversationId: 'conv_peer_1', partners }));
    assert.match(peerHtml, /data-testid="federation-peer-view"/);
    assert.match(peerHtml, /data-testid="federation-peer-status-badge"/);
    assert.match(peerHtml, /已连接/);
    assert.match(peerHtml, /data-testid="federation-sync-mount-btn"/);
    assert.match(peerHtml, /data-testid="federation-leave-room-btn"/);
  } finally {
    await new Promise<void>((r) => peerSrv.close(() => r()));
    federationStore.reset();
  }

  const sidebarHtml = renderToStaticMarkup(createElement(GroupChatsSection, {
    groupChats: [conv], collapsed: false, attention: { unreadCount: 0, runningCount: 0, awaitingCount: 0 },
    onToggleCollapsed: () => {}, onCreateGroup: () => {}, onRestoreBundledGroups: () => {},
    pinnedSet: new Set<string>(), searchQuery: '', partners, messagesByScope: {}, activeTurnsByScope: {},
    permissionsByConv: {}, effectiveReadSeqByConv: {}, activeNav: 'chat', activeConversationId: conv.id,
    onSelect: () => {}, onMarkRead: () => {}, onRename: () => {},
  }));
  assert.match(sidebarHtml, /data-testid="join-federated-group-btn"/);

  const dialogHtml = renderToStaticMarkup(createElement(JoinFederatedGroupDialog, { open: true, onClose: () => {} }));
  assert.match(dialogHtml, /data-testid="join-federated-group-dialog"/);
  assert.match(dialogHtml, /data-testid="join-federated-token-input"/);
  assert.match(dialogHtml, /data-testid="join-federated-submit-btn"/);
});

test('T166.6 federation.css uses zero backdrop-filter and only tokens.css vars; owned files meet line & complexity budgets', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const fedCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/federation/federation.css'), 'utf8');
  assert.equal(/backdrop-filter/i.test(fedCss), false, 'federation.css must not use backdrop-filter');
  for (const match of fedCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
    assert.ok(definedVars.has(match[1]), `Undefined CSS variable in federation.css: ${match[1]}`);
  }

  const ownedSourceFiles = [
    'packages/web-ui/src/api/federationClient.ts',
    'packages/web-ui/src/features/federation/federationStore.ts',
    'packages/web-ui/src/features/federation/FederationGroupSection.tsx',
    'packages/web-ui/src/features/federation/JoinFederatedGroupDialog.tsx',
    'packages/web-ui/src/features/federation/federatedMentionHelpers.ts',
    'packages/web-ui/src/features/federation/index.ts',
    'packages/web-ui/src/features/chat/GroupSettingsDrawer.tsx',
    'packages/web-ui/src/features/chat/InlinePermissionBar.tsx',
    'packages/web-ui/src/features/chat/MessageBubble.tsx',
    'packages/web-ui/src/features/composer/useComposerState.ts',
    'packages/web-ui/src/features/sidebar/GroupChatsSection.tsx',
  ];

  for (const rel of ownedSourceFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const lines = content.split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    const maxLines = rel.endsWith('MessageBubble.tsx') ? 490 : rel.endsWith('useComposerState.ts') ? 495 : 500;
    assert.ok(count <= maxLines, `${rel} exceeds ${maxLines}L (${count}L)`);

    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkAst = (node: ts.Node): void => {
      assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} must satisfy erasableSyntaxOnly (no enum)`);
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
        const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLines = endLine - startLine + 1;
        const isCallback = !ts.isFunctionDeclaration(node) && !ts.isMethodDeclaration(node) && !ts.isVariableDeclaration(node.parent);
        if (!isCallback) assert.ok(fnLines <= 50, `${rel}:${(node as { name?: ts.Identifier }).name?.text ?? 'fn'} exceeds 50L (${fnLines}L)`);
      }
      ts.forEachChild(node, checkAst);
    };
    ts.forEachChild(sf, checkAst);
  }
});
