/**
 * Purpose: Unit and regression tests for canonical partnerDisplayName resolution and UI name-over-ID formatting.
 * Context: Verifies resolvePartnerDisplayName, formatPartnerNamesList, default alias mapping, and composer/rollover helpers.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/partner-display-name.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, typescript, ../src/utils/partnerDisplayName.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatPartnerNamesList, resolvePartnerDisplayName } from '../src/utils/partnerDisplayName.ts';
import { buildQuotedContent, formatDispatchBadgeLabel } from '../src/features/composer/composerModel.ts';
import type { ChatMessageRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let tsxHookInstalled = false;
function ensureTsxHooks(): void {
  if (tsxHookInstalled) return;
  tsxHookInstalled = true;
  const req = createRequire(path.join(WEB_UI_ROOT, 'package.json'));
  const tsMod = req('typescript') as typeof import('typescript');
  registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = tsMod.transpileModule(source, {
          compilerOptions: { module: tsMod.ModuleKind.ESNext, target: tsMod.ScriptTarget.ESNext, jsx: tsMod.JsxEmit.ReactJSX },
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
    partnerId,
    name,
    description: '',
    defaultHarness: 'agy',
    modelTier: 'pro',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-17T00:00:00.000Z',
  };
}

describe('partnerDisplayName canonical resolver', () => {
  const partners = [
    makePartner('default', 'MBot'),
    makePartner('ops-steward', '运维管家'),
    makePartner('x-intel', 'X 订阅官'),
    makePartner('blank-name', '   '),
  ];

  it('prefers explicit name, then partner display name, and falls back to partnerId only when blank', () => {
    assert.equal(resolvePartnerDisplayName('ops-steward', partners, '自定义名'), '自定义名');
    assert.equal(resolvePartnerDisplayName('ops-steward', partners), '运维管家');
    assert.equal(resolvePartnerDisplayName('x-intel', partners), 'X 订阅官');
    assert.equal(resolvePartnerDisplayName('blank-name', partners), 'blank-name');
    assert.equal(resolvePartnerDisplayName('unknown-bot', partners), 'unknown-bot');
    assert.equal(resolvePartnerDisplayName('  ', partners), '');
  });

  it('normalizes default partner aliases and legacy default labels to MBot', () => {
    assert.equal(resolvePartnerDisplayName('default', []), 'MBot');
    assert.equal(resolvePartnerDisplayName('main', []), 'MBot');
    assert.equal(resolvePartnerDisplayName('antigravity', []), 'MBot');
    assert.equal(resolvePartnerDisplayName('default', [makePartner('default', 'Antigravity 主代理')]), 'MBot');
    assert.equal(resolvePartnerDisplayName('default', [makePartner('default', 'MBot Pro')]), 'MBot Pro');
  });

  it('formats partner lists and composer/rollover helpers with display names instead of raw @partnerId', async () => {
    ensureTsxHooks();
    const { formatEpochRolloverFallbackCopy } = await import('../src/features/chat/EpochRolloverNotice.tsx');
    assert.equal(formatPartnerNamesList(['ops-steward', 'x-intel', 'blank-name'], partners), '运维管家、X 订阅官、blank-name');
    assert.equal(formatDispatchBadgeLabel({ partnerId: 'ops-steward', action: 'woken' }, partners), '运维管家 · 已唤醒');
    assert.equal(
      formatDispatchBadgeLabel({ partnerId: 'x-intel', action: 'queued', receipt: { recipientId: 'r', wakeKind: 'queued', queueDepth: 3, otherQueuedPreviews: [] } }, partners),
      'X 订阅官 · 排队中 (3)',
    );
    assert.equal(
      buildQuotedContent('收到', { messageId: 'm1', senderKind: 'partner', senderId: 'ops-steward', excerpt: '检查日志' }, partners),
      '> 回复 运维管家: 检查日志\n\n收到',
    );
    const rolloverMsg: ChatMessageRecord = {
      rowId: 1,
      id: 'm-roll',
      streamSeq: 1,
      conversationId: 'c1',
      threadId: null,
      senderKind: 'system',
      senderId: 'system',
      content: '',
      mentions: [],
      createdAt: '2026-12-17T00:00:00.000Z',
      meta: { kind: 'epoch_rollover', partnerId: 'ops-steward', epochNo: 3, reason: 'idle_expired' },
    };
    assert.equal(
      formatEpochRolloverFallbackCopy(rolloverMsg, partners),
      '缓存空闲超时 · 已为 运维管家 自动开启新会话（Epoch #3）并载入黑板记忆',
    );
  });
});
