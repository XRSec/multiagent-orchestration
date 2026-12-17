/**
 * Purpose: Unit and integration tests for Track T188 Daemon backend bilingual (zh-CN / en-US) i18n.
 * Context: Verifies locale JSON parity, placeholder & brand term consistency, runtime locale switching, and WorkbenchSettingsStore sync.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t188-daemon-i18n.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), ../src/i18n/index.ts, ../src/settings/settings-store.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildFeishuWebhookBody } from '../src/callbacks/feishu-webhook.ts';
import type {
  ConversationRecord,
  PermissionTicketRecord,
  SmartRouteRecord,
} from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { ClaudeProviderDisabledError } from '../src/engines/claude-availability-guard.ts';
import { evaluateSmartRouteDryRun } from '../src/engines/smart-route-dry-run.ts';
import { describeSmartRouteSelectionReason } from '../src/engines/smart-route-resolver.ts';
import {
  decorateCrossNodePermissionTicket,
  CrossNodeTurnContextRegistry,
} from '../src/federation/cross-node-permission-guard.ts';
import { dt, getDaemonLocale, resolveDaemonLocale, setDaemonLocale } from '../src/i18n/index.ts';
import { buildProcessSummary } from '../src/imports/trajectory-cache-reader.ts';
import { SmartRouteNoAvailableSourceError } from '../src/orchestrator/default-startup-route-helper.ts';
import { NotificationService } from '../src/orchestrator/notification-service.ts';
import { assertConversationWritable } from '../src/orchestrator/post-message-pipeline.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '../../..');
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const BRAND_TERMS = ['MBot', 'Antigravity', 'Claude Code', 'Pro Trial', 'MCP'] as const;

function flattenKeys(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenKeys(v, full));
    } else if (typeof v === 'string') {
      out[full] = v;
    }
  }
  return out;
}

function extractPlaceholders(str: string): string[] {
  const vars = new Set<string>();
  for (const m of str.matchAll(/\{\{([^}]+)\}\}/g)) {
    vars.add(m[1].trim());
  }
  return [...vars].sort();
}

describe('T188 Daemon backend bilingual i18n', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setDaemonLocale('system');
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces exact key, placeholder, non-empty, and canonical brand term parity between zh-CN and en-US daemon.json', () => {
    const zhPath = path.join(REPO_ROOT, 'packages/daemon-server/src/i18n/locales/zh-CN/daemon.json');
    const enPath = path.join(REPO_ROOT, 'packages/daemon-server/src/i18n/locales/en-US/daemon.json');
    const zhFlat = flattenKeys(JSON.parse(fs.readFileSync(zhPath, 'utf8')));
    const enFlat = flattenKeys(JSON.parse(fs.readFileSync(enPath, 'utf8')));

    assert.deepEqual(Object.keys(enFlat).sort(), Object.keys(zhFlat).sort());
    for (const [key, zhVal] of Object.entries(zhFlat)) {
      const enVal = enFlat[key];
      assert.ok(zhVal.trim().length > 0, `zh-CN key ${key} must be non-empty`);
      assert.ok(enVal.trim().length > 0, `en-US key ${key} must be non-empty`);
      assert.equal(CJK_RE.test(enVal), false, `en-US key ${key} must not contain CJK: ${enVal}`);
      assert.deepEqual(extractPlaceholders(enVal), extractPlaceholders(zhVal), `Placeholder mismatch for ${key}`);
      for (const brand of BRAND_TERMS) {
        if (zhVal.includes(brand)) {
          assert.ok(enVal.includes(brand), `en-US key ${key} missing brand term "${brand}"`);
        }
      }
    }
  });

  it('defaults system locale to zh-CN inside Node test runner for backward compatibility', () => {
    assert.equal(resolveDaemonLocale('system'), 'zh-CN');
    assert.equal(getDaemonLocale(), 'zh-CN');
    assert.equal(resolveDaemonLocale('en-US'), 'en-US');
    assert.equal(resolveDaemonLocale('zh-CN'), 'zh-CN');
    assert.equal(dt('orchestrator.turnErrorFallback'), '执行失败');
  });

  it('switches notifications, Feishu webhook cards, smart-route reasons, and errors to en-US with zero CJK', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't188-i18n-'));
    tempDirs.push(tmp);
    const db = new DaemonSqliteStore(path.join(tmp, 'daemon.sqlite'));

    try {
      assert.equal(setDaemonLocale('en-US'), 'en-US');

      const emitted: Array<{ title: string; body: string }> = [];
      const notifSvc = new NotificationService({
        store: db,
        emitStreamEvent: (ev) => {
          if (ev.payload.type === 'notification') {
            emitted.push({ title: ev.payload.notification.title, body: ev.payload.notification.body });
          }
          return { seq: 1, timestamp: new Date().toISOString(), ...ev };
        },
      });
      notifSvc.handleStreamEnvelope({
        seq: 1,
        timestamp: new Date().toISOString(),
        conversationId: 'conv_missing',
        payload: {
          type: 'permission_ticket',
          ticket: {
            requestId: 'req_1',
            daemonSessionId: 'ds_1',
            conversationId: 'conv_missing',
            threadId: null,
            partnerId: 'alpha',
            toolName: 'bash',
            summary: 'Run tests',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
            status: 'pending',
            createdAt: new Date().toISOString(),
          } satisfies PermissionTicketRecord,
        },
      });
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].title, 'MBot Permission Required');
      assert.equal(CJK_RE.test(emitted[0].title + emitted[0].body), false);

      const feishuBody = buildFeishuWebhookBody({
        publicBaseUrl: 'https://mbot.example.com',
        payload: {
          source: 'mbot',
          callbackId: 'cb_1',
          label: 'Build Check',
          status: 'completed',
          summary: 'All green',
          conversationId: 'conv_1',
          runId: null,
          hop: 1,
          timestamp: new Date().toISOString(),
          conversationTitle: 'Core Squad',
          partnerName: 'Alpha',
          touchedFilesCount: 2,
          bodyText: 'All green',
        },
      }) as { card: { header: { title: { content: string } }; elements: Array<Record<string, unknown>> } };
      assert.equal(feishuBody.card.header.title.content, '[MBot] Core Squad · Completed');
      assert.equal(CJK_RE.test(JSON.stringify(feishuBody)), false);

      const route: SmartRouteRecord = {
        id: 'sr_1',
        name: 'Primary Route',
        strategy: 'auto',
        priorityPreset: 'quality',
        sources: [
          { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary', weight: 80 },
          { engine: 'claude-code', modelId: 'claude-sonnet-4-6', tier: 'fallback', weight: 20 },
        ],
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      const dryRun = evaluateSmartRouteDryRun(route, {
        isSourceAvailable: (s) => s.engine === 'agy',
        agyAccounts: [
          {
            id: 'acc_1',
            label: 'Primary Account',
            email: 'ops@example.com',
            fingerprint: 'fp_1',
            subscriptionTier: 'Pro',
            status: 'ready',
            paused: false,
            weight: 100,
            concurrencyLimit: null,
            verificationRequired: false,
            verificationUrl: null,
            isDefault: true,
            activeLeases: 1,
            quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 90, resetTime: null, pool: 'gemini' }] }],
            quotaUpdatedAt: null,
            cooldownUntil: null,
            lastError: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      });
      assert.equal(CJK_RE.test(dryRun.selectionReason + dryRun.explanation), false);
      assert.equal(CJK_RE.test(dryRun.skippedSources[0]?.reason ?? ''), false);
      const reason = describeSmartRouteSelectionReason(route, route.sources[0], { remainingPercent: 90, activeLeases: 1 });
      assert.equal(CJK_RE.test(reason), false);
      assert.match(reason, /Smart Route/);

      const claudeErr = new ClaudeProviderDisabledError();
      const routeErr = new SmartRouteNoAvailableSourceError('sr_1', 'Primary Route');
      assert.equal(CJK_RE.test(claudeErr.message), false);
      assert.match(claudeErr.message, /Claude Code/);
      assert.equal(CJK_RE.test(routeErr.message), false);
      assert.match(routeErr.message, /Smart Route/);

      assert.throws(
        () => assertConversationWritable({ archivedAt: '2026-01-01T00:00:00.000Z', trashedAt: null } as ConversationRecord),
        (err: Error) => !CJK_RE.test(err.message) && /archived/i.test(err.message),
      );

      const registry = new CrossNodeTurnContextRegistry();
      registry.register('conv_1::main::alpha', { callerNodeId: 'node-2', callerDisplayName: 'Alice', peerTrustPolicy: 'downgrade_to_ask' });
      const tagged = decorateCrossNodePermissionTicket(
        'conv_1::main::alpha',
        {
          requestId: 'r_1',
          daemonSessionId: 'ds_1',
          conversationId: 'conv_1',
          threadId: null,
          partnerId: 'alpha',
          toolName: 'bash',
          summary: 'Write file',
          options: [],
          status: 'pending',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        registry,
      );
      assert.ok(tagged.summary.startsWith('[Cross-Node Trigger · from Alice] '));
      assert.equal(CJK_RE.test(tagged.summary), false);

      const summary = buildProcessSummary({ durationMs: 1200, toolCalls: [] });
      assert.equal(summary.label, 'Duration 1.2s');
    } finally {
      db.close();
      setDaemonLocale('system');
    }

    assert.equal(getDaemonLocale(), 'zh-CN');
  });

  it('syncs active daemon locale when WorkbenchSettingsStore reads or updates locale', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't188-settings-'));
    tempDirs.push(tmp);
    const store = new WorkbenchSettingsStore({ stateDir: tmp, workspaceRoot: tmp });

    try {
      assert.equal(store.getSettings().locale, 'system');
      assert.equal(getDaemonLocale(), 'zh-CN');

      const updated = store.updateSettings({ locale: 'en-US' });
      assert.equal(updated.locale, 'en-US');
      assert.equal(getDaemonLocale(), 'en-US');
      assert.equal(dt('orchestrator.turnErrorFallback'), 'Execution failed');

      const reloaded = new WorkbenchSettingsStore({ stateDir: tmp, workspaceRoot: tmp });
      assert.equal(reloaded.getSettings().locale, 'en-US');
      assert.equal(getDaemonLocale(), 'en-US');
    } finally {
      setDaemonLocale('system');
    }

    assert.equal(getDaemonLocale(), 'zh-CN');
  });
});
