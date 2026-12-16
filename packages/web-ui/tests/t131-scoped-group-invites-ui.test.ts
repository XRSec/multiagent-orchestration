/**
 * Purpose: Automated UI, SSR, and API client verification for Track T131 scoped group invites and session audit/bulk-revoke.
 * Context: Tests remoteAuthClient invite/bulk-revoke methods, GroupGuestInviteSection, and RemoteAuthPanel scoped session badges.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t131-scoped-group-invites-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  createGroupInvite,
  listGroupInvites,
  redeemGroupInvite,
  revokeGroupInvite,
  revokeOtherRemoteSessions,
} from '../src/api/remoteAuthClient.ts';
import type {
  ConversationRecord,
  GroupInviteIssueResponse,
  GroupInviteSummary,
  RemoteAuthSessionSummary,
} from '../src/types/index.ts';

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

function makeMockFetch(responder: (url: string, init?: RequestInit) => { status?: number; body: unknown }): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const res = responder(url, init);
    return new Response(JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
}

describe('Track T131: Scoped Group Invites & Active Session Audit UI', () => {
  it('calls invite and bulk-revoke endpoints with credentials included via remoteAuthClient', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const inviteSummary: GroupInviteSummary = {
      id: 'inv_1',
      conversationId: 'conv_g1',
      role: 'read_only',
      label: 'Guest',
      maxUses: 5,
      usedCount: 1,
      createdAt: '2026-12-13T00:00:00.000Z',
      expiresAt: '2026-12-14T00:00:00.000Z',
      revokedAt: null,
      lastUsedAt: null,
    };
    const issueResp: GroupInviteIssueResponse = {
      invite: inviteSummary,
      token: 'tok_secret_123456',
      invitePath: '/?invite=tok_secret_123456',
      inviteUrl: 'https://mbot.example.com/?invite=tok_secret_123456',
    };

    const fetchMock = makeMockFetch((url, init) => {
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      assert.equal(init?.credentials, 'include');
      if (url.endsWith('/api/auth/invites?conversationId=conv_g1')) return { body: { ok: true, data: [inviteSummary] } };
      if (url.endsWith('/api/auth/invites') && init?.method === 'POST') return { status: 201, body: { ok: true, data: issueResp } };
      if (url.endsWith('/api/auth/invites/inv_1') && init?.method === 'DELETE') return { body: { ok: true, data: { revoked: true, id: 'inv_1' } } };
      if (url.endsWith('/api/auth/invites/redeem') && init?.method === 'POST') {
        return {
          body: {
            ok: true,
            data: {
              authenticated: true,
              session: {
                id: 'sess_guest',
                userAgent: 'Safari',
                remoteIp: '203.0.113.5',
                createdAt: '2026-12-13T00:00:00.000Z',
                lastSeenAt: '2026-12-13T00:00:00.000Z',
                expiresAt: '2027-01-12T00:00:00.000Z',
                scope: { conversationId: 'conv_g1', role: 'read_only', inviteId: 'inv_1' },
              },
            },
          },
        };
      }
      if (url.endsWith('/api/auth/sessions') && init?.method === 'DELETE') {
        return { body: { ok: true, data: { revokedCount: 2, keptSessionId: 'sess_owner' } } };
      }
      throw new Error(`Unexpected fetch: ${init?.method} ${url}`);
    });

    const listed = await listGroupInvites('http://127.0.0.1:4310/', 'conv_g1', fetchMock);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, 'inv_1');

    const created = await createGroupInvite('http://127.0.0.1:4310', { conversationId: 'conv_g1', role: 'read_only', maxUses: 5 }, fetchMock);
    assert.equal(created.token, 'tok_secret_123456');

    const revoked = await revokeGroupInvite('http://127.0.0.1:4310', 'inv_1', fetchMock);
    assert.equal(revoked.revoked, true);

    const redeemed = await redeemGroupInvite('http://127.0.0.1:4310', 'tok_secret_123456', fetchMock);
    assert.equal(redeemed.authenticated, true);
    assert.deepEqual(redeemed.session?.scope, { conversationId: 'conv_g1', role: 'read_only', inviteId: 'inv_1' });

    const bulk = await revokeOtherRemoteSessions('http://127.0.0.1:4310', fetchMock);
    assert.deepEqual(bulk, { revokedCount: 2, keptSessionId: 'sess_owner' });
    assert.equal(calls.length, 5);
  });

  it('SSR renders GroupGuestInviteSection controls, issued link box, and active invite rows', async () => {
    ensureTsxHooks();
    const { GroupGuestInviteSection } = await import('../src/features/settings/remote/GroupGuestInviteSection.tsx');

    const conversations: ConversationRecord[] = [
      {
        id: 'conv_group_1',
        kind: 'group',
        title: 'Design Review',
        replyMode: 'mentioned',
        cwd: '/tmp/ws',
        keepAlive: true,
        members: [],
        archivedAt: null,
        trashedAt: null,
        createdAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T00:00:00.000Z',
      },
    ];
    const invite: GroupInviteSummary = {
      id: 'inv_ui_1',
      conversationId: 'conv_group_1',
      role: 'collaborator',
      label: 'Design Partner',
      maxUses: 5,
      usedCount: 1,
      createdAt: '2026-12-13T00:00:00.000Z',
      expiresAt: '2026-12-14T00:00:00.000Z',
    };
    const issued: GroupInviteIssueResponse = {
      invite,
      token: 'tok_ui_12345678',
      invitePath: '/?invite=tok_ui_12345678',
      inviteUrl: 'https://mbot.example.com/?invite=tok_ui_12345678',
    };

    const html = renderToStaticMarkup(
      createElement(GroupGuestInviteSection, {
        daemonBaseUrl: 'http://127.0.0.1:4310',
        conversations,
        initialInvites: [invite],
        initialIssued: issued,
      }),
    );

    assert.match(html, /data-testid="group-guest-invite-section"/);
    assert.match(html, /data-testid="guest-invite-conversation-select"/);
    assert.doesNotMatch(html, /Design Review \(conv_group_1\)/, 'should not expose raw conv ID next to group title');
    assert.doesNotMatch(html, /data-testid="guest-invite-conversation-input"/, 'should hide raw ID input when groups exist');
    const emptyHtml = renderToStaticMarkup(createElement(GroupGuestInviteSection, { daemonBaseUrl: 'http://127.0.0.1:4310', conversations: [], initialInvites: [] }));
    assert.match(emptyHtml, /data-testid="guest-invite-conversation-input"/);
    assert.match(html, /只读访客/);
    assert.match(html, /协作访客/);
    assert.match(html, /data-testid="guest-invite-created-result"/);
    assert.match(html, /https:\/\/mbot\.example\.com\/\?invite=tok_ui_12345678/);
    assert.match(html, /data-testid="copy-guest-invite-link-btn"/);
    assert.match(html, /data-testid="guest-invites-list"/);
    assert.match(html, /data-testid="guest-invite-inv_ui_1"/);
    assert.match(html, /已使用 1\/5 次/);
    assert.match(html, /data-testid="revoke-invite-inv_ui_1"/);
  });

  it('SSR renders scoped guest badges and bulk revoke button in RemoteAuthPanel while keeping future-shell testids', async () => {
    ensureTsxHooks();
    const { RemoteAuthPanel } = await import('../src/features/settings/remote/RemoteAuthPanel.tsx');

    const sessions: RemoteAuthSessionSummary[] = [
      {
        id: 'sess_owner',
        userAgent: 'Mozilla/5.0 (Macintosh)',
        remoteIp: '198.51.100.1',
        createdAt: '2026-12-13T00:00:00.000Z',
        lastSeenAt: '2026-12-13T01:00:00.000Z',
        expiresAt: '2027-01-12T00:00:00.000Z',
        current: true,
      },
      {
        id: 'sess_ro',
        userAgent: 'iPhone Safari',
        remoteIp: '198.51.100.2',
        createdAt: '2026-12-13T00:00:00.000Z',
        lastSeenAt: '2026-12-13T01:05:00.000Z',
        expiresAt: '2027-01-12T00:00:00.000Z',
        scope: { conversationId: 'conv_group_1', role: 'read_only', inviteId: 'inv_1' },
      },
      {
        id: 'sess_collab',
        userAgent: 'Android Chrome',
        remoteIp: '198.51.100.3',
        createdAt: '2026-12-13T00:00:00.000Z',
        lastSeenAt: '2026-12-13T01:06:00.000Z',
        expiresAt: '2027-01-12T00:00:00.000Z',
        scope: { conversationId: 'conv_group_2', role: 'collaborator', inviteId: 'inv_2' },
      },
    ];

    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(RemoteAuthPanel, {
        passwordDraft: 'secret',
        showPassword: false,
        copiedPassword: false,
        savingPassword: false,
        passwordError: null,
        passwordFeedback: null,
        pairBusy: false,
        pairResult: null,
        copiedPairLink: false,
        pairError: null,
        sessions,
        sessionsLoading: false,
        revokingId: null,
        onPasswordDraftChange: noop,
        onToggleShowPassword: noop,
        onGeneratePassword: noop,
        onCopyPassword: noop,
        onSavePassword: noop,
        onGeneratePairLink: noop,
        onCopyPairLink: noop,
        onRefreshSessions: noop,
        onRevokeSession: noop,
        onRevokeOtherSessions: noop,
      }),
    );

    assert.match(html, /data-testid="revoke-other-sessions-btn"/);
    assert.match(html, /data-testid="session-scope-role-sess_ro"[^>]*>只读访客</);
    assert.match(html, /data-testid="session-scope-conv-sess_ro"[^>]*>conv_group_1</);
    assert.match(html, /data-testid="session-scope-role-sess_collab"[^>]*>协作访客</);
    assert.match(html, /data-testid="session-scope-conv-sess_collab"[^>]*>conv_group_2</);
    assert.match(html, /data-testid="group-guest-invite-section"/);
    assert.match(html, /data-testid="remote-future-shells"/);
    assert.match(html, /data-testid="future-shell-group-guest-invite"/);

    // Only current session -> bulk revoke button hidden
    const singleHtml = renderToStaticMarkup(
      createElement(RemoteAuthPanel, {
        passwordDraft: 'secret',
        showPassword: false,
        copiedPassword: false,
        savingPassword: false,
        passwordError: null,
        passwordFeedback: null,
        pairBusy: false,
        pairResult: null,
        copiedPairLink: false,
        pairError: null,
        sessions: [sessions[0]],
        sessionsLoading: false,
        revokingId: null,
        onPasswordDraftChange: noop,
        onToggleShowPassword: noop,
        onGeneratePassword: noop,
        onCopyPassword: noop,
        onSavePassword: noop,
        onGeneratePairLink: noop,
        onCopyPairLink: noop,
        onRefreshSessions: noop,
        onRevokeSession: noop,
      }),
    );
    assert.doesNotMatch(singleHtml, /data-testid="revoke-other-sessions-btn"/);
  });
});
