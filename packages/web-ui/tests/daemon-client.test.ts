/**
 * Purpose: Integration tests for createDaemonClient against an ephemeral node:http loopback server.
 * Context: Verifies envelope unwrapping ({ ok: true, data }) and DaemonApiError mapping ({ ok: false, error }).
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, ../src/api/daemonClient.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DaemonApiError, createDaemonClient } from '../src/api/daemonClient.ts';

interface RouteOutcome {
  status: number;
  body: unknown;
}

type RouteHandler = (req: http.IncomingMessage, bodyText: string) => RouteOutcome;

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function withMockDaemonServer(
  handler: RouteHandler,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const bodyText = await readRequestBody(req);
      const outcome = handler(req, bodyText);
      res.writeHead(outcome.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(outcome.body));
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

test('createDaemonClient unwraps { ok: true, data } across core daemon endpoints', async () => {
  const seenRequests: string[] = [];

  await withMockDaemonServer(
    (req, bodyText) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seenRequests.push(`${req.method} ${url.pathname}${url.search}`);

      if (req.method === 'GET' && url.pathname === '/api/health') {
        return { status: 200, body: { ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 2, latestSeq: 42, partnerCount: 3 } } };
      }
      if (req.method === 'GET' && url.pathname === '/api/partners') {
        return { status: 200, body: { ok: true, data: [{ partnerId: 'alpha', name: 'Alpha' }] } };
      }
      if (req.method === 'POST' && url.pathname === '/api/conversations') {
        const parsed = JSON.parse(bodyText) as { title: string };
        return { status: 201, body: { ok: true, data: { id: 'c1', title: parsed.title } } };
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations/c1/messages') {
        return { status: 200, body: { ok: true, data: [{ id: 'm1', content: 'hi', threadId: url.searchParams.get('threadId') }] } };
      }
      if (req.method === 'POST' && url.pathname === '/api/permissions/req-1/respond') {
        return { status: 200, body: { ok: true, data: { requestId: 'req-1', status: 'selected', selectedOptionId: 'allow' } } };
      }
      if (req.method === 'POST' && url.pathname === '/api/handoffs') {
        return { status: 201, body: { ok: true, data: { handoffId: 'ho-1', status: 'running' } } };
      }
      if (req.method === 'POST' && url.pathname === '/api/routines/rt-1/run') {
        return { status: 200, body: { ok: true, data: { routine: { id: 'rt-1' }, suppressedIdle: false } } };
      }
      if (req.method === 'GET' && url.pathname === '/api/imports/scan') {
        return {
          status: 200,
          body: {
            ok: true,
            data: [
              {
                source: 'antigravity',
                externalId: 'ext-1',
                title: 'Imported AGY Session',
                cwd: '/workspace/mbot',
                detectedAgent: 'global-assistant',
                model: 'gemini-2.5-pro',
                stepCount: 124,
                updatedAt: '2026-12-02T11:00:00Z',
                alreadyImported: false,
              },
            ],
          },
        };
      }
      if (req.method === 'POST' && url.pathname === '/api/imports/execute') {
        const parsed = JSON.parse(bodyText) as { source: string; externalId: string; forceReimport?: boolean };
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              conversation: { id: 'conv-imp-1', title: `Imported ${parsed.externalId}` },
              partnerId: 'global-assistant',
              harness: 'agy',
              useDefaultAgent: false,
              detectedAgent: 'global-assistant',
              model: 'gemini-2.5-pro',
              importedMessageCount: 8,
              importedToolCallCount: 124,
              pendingImportHandoff: Boolean(parsed.forceReimport),
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Route missing' } } };
    },
    async (baseUrl) => {
      const client = createDaemonClient(baseUrl);
      assert.equal(client.buildEventsUrl(15, 'c1'), `${baseUrl}/api/events?afterSeq=15&conversationId=c1`);

      const health = await client.getHealth();
      assert.equal(health.latestSeq, 42);

      const partners = await client.listPartners();
      assert.equal(partners[0]?.partnerId, 'alpha');

      const conv = await client.createConversation({
        kind: 'dm',
        title: 'Test DM',
        cwd: '/repo',
        members: [{ partnerId: 'alpha' }],
      });
      assert.equal(conv.id, 'c1');

      const msgs = await client.listMessages({ conversationId: 'c1', threadId: 'th-9', limit: 20 });
      assert.equal(msgs[0]?.threadId, 'th-9');

      const perm = await client.respondPermission('req-1', { optionId: 'allow' });
      assert.equal(perm.status, 'selected');

      const handoff = await client.createTaskHandoff({
        conversationId: 'c1',
        fromPartnerId: 'alpha',
        toPartnerId: 'beta',
        objective: 'Review',
      });
      assert.equal(handoff.handoffId, 'ho-1');

      const triggered = await client.triggerRoutineNow('rt-1');
      assert.equal(triggered.suppressedIdle, false);

      const scanned = await client.scanImports();
      assert.equal(scanned.length, 1);
      assert.equal(scanned[0]?.source, 'antigravity');
      assert.equal(scanned[0]?.stepCount, 124);

      const executed = await client.executeImport({
        source: 'antigravity',
        externalId: 'ext-1',
        forceReimport: true,
      });
      assert.equal(executed.conversation.id, 'conv-imp-1');
      assert.equal(executed.importedToolCallCount, 124);
      assert.equal(executed.pendingImportHandoff, true);
    },
  );

  assert.equal(seenRequests.includes('GET /api/conversations/c1/messages?threadId=th-9&limit=20'), true);
  assert.equal(seenRequests.includes('GET /api/imports/scan'), true);
  assert.equal(seenRequests.includes('POST /api/imports/execute'), true);
});

test('createDaemonClient throws DaemonApiError when daemon returns { ok: false, error }', async () => {
  await withMockDaemonServer(
    () => ({
      status: 409,
      body: { ok: false, error: { code: 'CONFLICT', message: 'Duplicate conversation id' } },
    }),
    async (baseUrl) => {
      const client = createDaemonClient(baseUrl);
      await assert.rejects(
        () => client.createConversation({ kind: 'dm', title: 'Conflict', cwd: '/repo', members: [{ partnerId: 'alpha' }] }),
        (err: unknown) =>
          err instanceof DaemonApiError && err.status === 409 && err.code === 'CONFLICT' && err.message === 'Duplicate conversation id',
      );
    },
  );
});

test('createDaemonClient executes batch imports and partner soul lookup against Phase 4A routes with zero 400/404', async () => {
  const statuses: number[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  await withMockDaemonServer(
    (req, bodyText) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/api/imports/execute') {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>;
        bodies.push(parsed);
        const valid = typeof parsed.source === 'string' && typeof parsed.externalId === 'string';
        statuses.push(valid ? 200 : 400);
        return valid
          ? { status: 200, body: { ok: true, data: { conversation: { id: `conv-${parsed.externalId}` }, importedMessageCount: 12 } } }
          : { status: 400, body: { ok: false, error: { code: 'VALIDATION_ERROR', message: 'Missing fields' } } };
      }
      if (req.method === 'GET' && url.pathname === '/api/partners') {
        statuses.push(200);
        return { status: 200, body: { ok: true, data: [{ partnerId: 'default-agy', name: 'AGY Default', description: 'Built-in' }] } };
      }
      statuses.push(404);
      return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Route missing' } } };
    },
    async (baseUrl) => {
      const client = createDaemonClient(baseUrl);
      const batch = await client.executeImports({
        candidates: [
          { key: 'antigravity::b72a43f6', source: 'antigravity-desktop', externalId: 'b72a43f6' },
          { key: 'claude-code::cc-01', source: 'claude-code', externalId: 'cc-01' },
        ],
      });
      assert.deepEqual(batch.importedConversationIds, ['conv-b72a43f6', 'conv-cc-01']);
      assert.deepEqual(bodies[0], { source: 'antigravity', externalId: 'b72a43f6' });
      assert.deepEqual(bodies[1], { source: 'claude-code', externalId: 'cc-01' });
      const soul = await client.getPartnerSoul('default-agy');
      assert.deepEqual(soul, { partnerId: 'default-agy', content: '' });
      assert.equal(statuses.every((code) => code === 200), true);
    },
  );
});

test('createDaemonClient steerSession forwards non-empty attachments and omits empty/undefined attachments', async () => {
  const seenRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
  await withMockDaemonServer(
    (req, bodyText) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/steer')) {
        seenRequests.push({ path: url.pathname, body: JSON.parse(bodyText) as Record<string, unknown> });
        return { status: 200, body: { ok: true, data: { outcome: 'injected' } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Route missing' } } };
    },
    async (baseUrl) => {
      const client = createDaemonClient(baseUrl);
      const attachment = {
        id: 'img-1',
        name: 'shot.png',
        mimeType: 'image/png' as const,
        dataBase64: 'iVBORw0KGgo=',
      };

      const withImg = await client.steerSession('sess/1', 'check screenshot', [attachment]);
      assert.equal(withImg.outcome, 'injected');

      const withoutImg = await client.steerSession('sess-2', 'text only');
      assert.equal(withoutImg.outcome, 'injected');

      const emptyImg = await client.steerSession('sess-3', 'empty array', []);
      assert.equal(emptyImg.outcome, 'injected');

      assert.deepEqual(seenRequests, [
        { path: '/api/sessions/sess%2F1/steer', body: { text: 'check screenshot', attachments: [attachment] } },
        { path: '/api/sessions/sess-2/steer', body: { text: 'text only' } },
        { path: '/api/sessions/sess-3/steer', body: { text: 'empty array' } },
      ]);
    },
  );
});
