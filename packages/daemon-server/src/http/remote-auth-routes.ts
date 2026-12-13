/**
 * Purpose: HTTP REST route builders for password-only remote authentication (/api/auth/*).
 * Context: Exposes status, login, logout, 5-minute single-use mobile pair-code issuance/redemption, and remote session management.
 * Exports/Usage: Export buildRemoteAuthRoutes from './remote-auth-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../contracts.ts, ./remote-access-guard.ts, ./remote-auth-store.ts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CreateGroupInviteInputSchema,
  RedeemGroupInviteInputSchema,
  RemoteAuthLoginInputSchema,
  RemoteAuthRedeemInputSchema,
  type DaemonServiceFacade,
  type GroupInviteIssueResponse,
  type RemoteAuthStatusResponse,
  type RemotePairCodeResponse,
  type RemoteSessionScope,
} from '../contracts.ts';
import type { GroupInviteRedeemFailureReason } from './group-invite-store.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import {
  extractClientIp,
  extractSessionTokenFromRequest,
  isDirectLoopbackRequest,
  resolveRemoteAccessSettings,
  timingSafeStringEqual,
  validateRemoteRequestCredentials,
} from './remote-access-guard.ts';
import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SEC,
  toSessionSummary,
  type RemoteAuthSessionStore,
} from './remote-auth-store.ts';

function shouldUseSecureCookie(req: IncomingMessage, publicBaseUrl: string): boolean {
  const protoHeader = req.headers['x-forwarded-proto'];
  const firstProto = (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader)
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  if (firstProto === 'https') return true;
  return publicBaseUrl.toLowerCase().startsWith('https://');
}

function buildSessionCookieHeader(token: string, secure: boolean): string {
  const base = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SEC}`;
  return secure ? `${base}; Secure` : base;
}

function buildClearCookieHeader(secure: boolean): string {
  const base = `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
  return secure ? `${base}; Secure` : base;
}

function extractUserAgent(req: IncomingMessage): string {
  const raw = req.headers['user-agent'];
  if (Array.isArray(raw)) return raw[0] ?? 'Unknown device';
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'Unknown device';
}

function sendRateLimited(res: ServerResponse, sendJson: HttpRouteHelpers['sendJson'], retryAfterSec: number): void {
  res.setHeader('Retry-After', String(retryAfterSec));
  sendJson(res, 429, {
    ok: false,
    error: {
      code: 'RATE_LIMITED',
      message: `Too many failed login attempts. Retry in ${retryAfterSec}s.`,
    },
  });
}

function buildAuthStatusResponse(
  req: IncomingMessage,
  facade: DaemonServiceFacade,
  authStore: RemoteAuthSessionStore,
): RemoteAuthStatusResponse {
  const remoteAccess = resolveRemoteAccessSettings(facade);
  const isLocal = isDirectLoopbackRequest(req);
  const passwordConfigured = remoteAccess.password.length > 0;
  const remoteEnabled =
    passwordConfigured &&
    (remoteAccess.allowedDomains.length > 0 ||
      remoteAccess.bindHost === '0.0.0.0' ||
      remoteAccess.publicBaseUrl.length > 0);
  const cred = isLocal ? null : validateRemoteRequestCredentials(req, remoteAccess, authStore);
  const authenticated = isLocal || Boolean(cred?.valid && (passwordConfigured || cred.sessionScope));
  return {
    authenticated,
    isLocal,
    passwordConfigured,
    remoteEnabled,
    publicBaseUrl: remoteAccess.publicBaseUrl,
    listenPort: remoteAccess.listenPort,
    bindHost: remoteAccess.bindHost,
    allowedDomains: [...remoteAccess.allowedDomains],
    futureShells: {
      remoteServerClient: 'planned',
      groupGuestInvite: 'planned',
    },
  };
}

function issueSessionAndCookie(
  req: IncomingMessage,
  res: ServerResponse,
  publicBaseUrl: string,
  authStore: RemoteAuthSessionStore,
  sendJson: HttpRouteHelpers['sendJson'],
  scope?: RemoteSessionScope,
): void {
  const session = authStore.createSession({
    userAgent: extractUserAgent(req),
    remoteIp: extractClientIp(req),
    ...(scope ? { scope } : {}),
  });
  res.setHeader('Set-Cookie', buildSessionCookieHeader(session.token, shouldUseSecureCookie(req, publicBaseUrl)));
  sendJson(res, 200, {
    ok: true,
    data: {
      authenticated: true,
      session: toSessionSummary(session, session.id),
    },
  });
}

async function handlePasswordLogin(
  req: IncomingMessage,
  res: ServerResponse,
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  authStore: RemoteAuthSessionStore,
): Promise<void> {
  const remoteAccess = resolveRemoteAccessSettings(facade);
  if (remoteAccess.password.length === 0) {
    helpers.sendJson(res, 403, {
      ok: false,
      error: { code: 'REMOTE_PASSWORD_NOT_SET', message: 'Remote access requires configuring a password in Settings first.' },
    });
    return;
  }
  const clientIp = extractClientIp(req);
  const limit = authStore.checkRateLimit(clientIp);
  if (!limit.allowed) { sendRateLimited(res, helpers.sendJson, limit.retryAfterSec); return; }
  const body = helpers.parseSchema(RemoteAuthLoginInputSchema, await helpers.readJsonBody(req));
  if (!timingSafeStringEqual(body.password, remoteAccess.password)) {
    authStore.recordLoginFailure(clientIp);
    helpers.sendJson(res, 401, { ok: false, error: { code: 'INVALID_PASSWORD', message: 'Invalid remote access password.' } });
    return;
  }
  authStore.clearLoginFailures(clientIp);
  issueSessionAndCookie(req, res, remoteAccess.publicBaseUrl, authStore, helpers.sendJson);
}

async function handlePairCodeRedeem(
  req: IncomingMessage,
  res: ServerResponse,
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  authStore: RemoteAuthSessionStore,
): Promise<void> {
  const remoteAccess = resolveRemoteAccessSettings(facade);
  const clientIp = extractClientIp(req);
  const limit = authStore.checkRateLimit(clientIp);
  if (!limit.allowed) { sendRateLimited(res, helpers.sendJson, limit.retryAfterSec); return; }
  const body = helpers.parseSchema(RemoteAuthRedeemInputSchema, await helpers.readJsonBody(req));
  if (!authStore.consumePairCode(body.code)) {
    authStore.recordLoginFailure(clientIp);
    helpers.sendJson(res, 401, { ok: false, error: { code: 'INVALID_PAIR_CODE', message: 'Pair code is invalid or expired.' } });
    return;
  }
  authStore.clearLoginFailures(clientIp);
  issueSessionAndCookie(req, res, remoteAccess.publicBaseUrl, authStore, helpers.sendJson);
}

const INVITE_REDEEM_MESSAGES: Record<GroupInviteRedeemFailureReason, string> = {
  INVITE_NOT_FOUND: 'Group invite token is invalid.',
  INVITE_REVOKED: 'Group invite has been revoked.',
  INVITE_EXPIRED: 'Group invite has expired.',
  INVITE_EXHAUSTED: 'Group invite has reached its maximum usage limit.',
};

async function handleGroupInviteRedeem(
  req: IncomingMessage,
  res: ServerResponse,
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  authStore: RemoteAuthSessionStore,
): Promise<void> {
  const remoteAccess = resolveRemoteAccessSettings(facade);
  const clientIp = extractClientIp(req);
  const limit = authStore.checkRateLimit(clientIp);
  if (!limit.allowed) { sendRateLimited(res, helpers.sendJson, limit.retryAfterSec); return; }
  const body = helpers.parseSchema(RedeemGroupInviteInputSchema, await helpers.readJsonBody(req));
  const result = authStore.invites.redeemInvite(body.token);
  if (!result.ok) {
    authStore.recordLoginFailure(clientIp);
    helpers.sendJson(res, 401, {
      ok: false,
      error: { code: result.reason, message: INVITE_REDEEM_MESSAGES[result.reason] },
    });
    return;
  }
  authStore.clearLoginFailures(clientIp);
  const scope: RemoteSessionScope = {
    conversationId: result.invite.conversationId,
    role: result.invite.role,
    inviteId: result.invite.id,
  };
  issueSessionAndCookie(req, res, remoteAccess.publicBaseUrl, authStore, helpers.sendJson, scope);
}

function buildGroupInviteRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  authStore: RemoteAuthSessionStore,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/auth/invites', ({ res, url }) => {
      const conversationId = url.searchParams.get('conversationId')?.trim() || undefined;
      sendJson(res, 200, { ok: true, data: authStore.invites.listInvites(conversationId) });
    }),
    route('POST', '/api/auth/invites', async ({ req, res }) => {
      const remoteAccess = resolveRemoteAccessSettings(facade);
      const input = parseSchema(CreateGroupInviteInputSchema, await readJsonBody(req));
      const issued = authStore.invites.createInvite(input);
      const invitePath = `/?invite=${encodeURIComponent(issued.token)}`;
      const payload: GroupInviteIssueResponse = {
        invite: issued.invite,
        token: issued.token,
        invitePath,
        inviteUrl: remoteAccess.publicBaseUrl ? `${remoteAccess.publicBaseUrl}${invitePath}` : null,
      };
      sendJson(res, 201, { ok: true, data: payload });
    }),
    route('POST', '/api/auth/invites/redeem', ({ req, res }) =>
      handleGroupInviteRedeem(req, res, facade, helpers, authStore),
    ),
    route('DELETE', '/api/auth/invites/:id', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: { revoked: authStore.invites.revokeInvite(params.id), id: params.id } });
    }),
  ];
}

export function buildRemoteAuthRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  authStore: RemoteAuthSessionStore,
): RouteDef[] {
  const { route, sendJson } = helpers;
  return [
    route('GET', '/api/auth/status', ({ req, res }) => {
      sendJson(res, 200, { ok: true, data: buildAuthStatusResponse(req, facade, authStore) });
    }),
    route('POST', '/api/auth/login', ({ req, res }) => handlePasswordLogin(req, res, facade, helpers, authStore)),
    route('POST', '/api/auth/logout', ({ req, res }) => {
      const remoteAccess = resolveRemoteAccessSettings(facade);
      authStore.revokeSessionByToken(extractSessionTokenFromRequest(req));
      res.setHeader('Set-Cookie', buildClearCookieHeader(shouldUseSecureCookie(req, remoteAccess.publicBaseUrl)));
      sendJson(res, 200, { ok: true, data: { loggedOut: true } });
    }),
    route('POST', '/api/auth/pair-code', ({ res }) => {
      const remoteAccess = resolveRemoteAccessSettings(facade);
      const pair = authStore.createPairCode();
      const pairPath = `/?pair=${encodeURIComponent(pair.code)}`;
      const payload: RemotePairCodeResponse = {
        code: pair.code, expiresAt: pair.expiresAt, pairPath,
        pairUrl: remoteAccess.publicBaseUrl ? `${remoteAccess.publicBaseUrl}${pairPath}` : null,
      };
      sendJson(res, 200, { ok: true, data: payload });
    }),
    route('POST', '/api/auth/redeem', ({ req, res }) => handlePairCodeRedeem(req, res, facade, helpers, authStore)),
    route('POST', '/api/auth/sse-ticket', ({ res }) => {
      const issued = authStore.createSseTicket();
      sendJson(res, 200, { ok: true, data: { ticket: issued.ticket, expiresAt: issued.expiresAt } });
    }),
    route('GET', '/api/auth/sessions', ({ req, res }) => {
      const current = authStore.validateSessionToken(extractSessionTokenFromRequest(req));
      sendJson(res, 200, { ok: true, data: authStore.listSessions(current?.id ?? null) });
    }),
    route('DELETE', '/api/auth/sessions', ({ req, res }) => {
      const current = authStore.validateSessionToken(extractSessionTokenFromRequest(req));
      const keptSessionId = current?.id ?? null;
      sendJson(res, 200, { ok: true, data: { revokedCount: authStore.revokeOtherSessions(keptSessionId), keptSessionId } });
    }),
    route('DELETE', '/api/auth/sessions/:id', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: { revoked: authStore.revokeSessionById(params.id), id: params.id } });
    }),
    ...buildGroupInviteRoutes(facade, helpers, authStore),
  ];
}
