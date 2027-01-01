/**
 * Purpose: Regression tests for concurrent Antigravity quota refresh state isolation, bounded batch refresh, and AskQuestion dock dedupe.
 * Context: Verifies daemonStoreAgyPoolRefresh partial merge + agyRefreshingAccountIds and ComposerAskQuestionDock resolved-ticket guard.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/agy-pool-concurrent-refresh-and-ask-dedupe.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, ../src/store/daemonStore.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import { refreshAllAgyAccountsUsage } from '../src/store/daemonStoreAgyPoolRefresh.ts';
import type { AntigravityAccountSummary, AntigravityAccountsSnapshot } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
class NoopES implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen = null;
  onerror = null;
  constructor(url: string) { this.url = url; }
  addEventListener(): void {}
  close(): void { this.readyState = 2; }
}

function makeAcc(id: string, rem: number, extra: Partial<AntigravityAccountSummary> = {}): AntigravityAccountSummary {
  return {
    id, label: id, email: `${id}@example.com`, fingerprint: `fp-${id}`, subscriptionTier: 'PRO',
    paused: false, weight: 1, concurrencyLimit: null, activeLeases: 0, status: 'ready',
    verificationRequired: false, verificationUrl: null,
    quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: rem, resetTime: null }] }],
    quotaUpdatedAt: '2026-12-17T00:00:00Z', cooldownUntil: null, lastError: null, isDefault: id === 'acc-1',
    createdAt: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z', ...extra,
  };
}

function makeSnap(accounts: AntigravityAccountSummary[]): AntigravityAccountsSnapshot {
  return { strategy: 'least-busy', defaultAccountId: accounts[0]?.id ?? null, accounts, browserLogin: { running: false, startedAt: null, stage: null, lastError: null } };
}

describe('Antigravity concurrent quota refresh & batch refresh', () => {
  it('tracks multiple concurrent refreshing IDs independently and merges account results without out-of-order clobber', async () => {
    const initial = [makeAcc('acc-1', 50), makeAcc('acc-2', 50)];
    const resolvers = new Map<string, (v: { account: AntigravityAccountSummary; snapshot: AntigravityAccountsSnapshot }) => void>();
    const store = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:1',
      createEventSource: (u) => new NoopES(u),
      createClient: () => ({
        listAntigravityAccounts: async () => makeSnap(initial),
        refreshAntigravityAccountUsage: (id: string) => new Promise((resolve) => { resolvers.set(id, resolve); }),
      }) as never,
    });
    await store.loadAntigravityAccounts!();

    const p1 = store.refreshAntigravityAccountUsage!('acc-1');
    const p2 = store.refreshAntigravityAccountUsage!('acc-2');
    assert.deepEqual(store.getState().agyRefreshingAccountIds, ['acc-1', 'acc-2']);

    const acc2Updated = makeAcc('acc-2', 92);
    resolvers.get('acc-2')!({ account: acc2Updated, snapshot: makeSnap([makeAcc('acc-1', 50), acc2Updated]) });
    await p2;
    assert.deepEqual(store.getState().agyRefreshingAccountIds, ['acc-1']);
    assert.equal(store.getState().agyAccounts.find((a) => a.id === 'acc-2')?.quotaGroups[0]?.buckets[0]?.remainingPercent, 92);

    const acc1Updated = makeAcc('acc-1', 88);
    resolvers.get('acc-1')!({ account: acc1Updated, snapshot: makeSnap([acc1Updated, makeAcc('acc-2', 50)]) });
    await p1;
    assert.deepEqual(store.getState().agyRefreshingAccountIds, []);
    assert.equal(store.getState().agyAccounts.find((a) => a.id === 'acc-1')?.quotaGroups[0]?.buckets[0]?.remainingPercent, 88);
    assert.equal(store.getState().agyAccounts.find((a) => a.id === 'acc-2')?.quotaGroups[0]?.buckets[0]?.remainingPercent, 92);
  });

  it('refreshAllAntigravityAccountsUsage includes paused accounts, skips logged-out accounts, bounds concurrency, and reports verification/error summary', async () => {
    const accounts = [
      makeAcc('a1', 50),
      makeAcc('a2', 50),
      makeAcc('a3', 50),
      makeAcc('a-paused', 40, { paused: true, status: 'paused' }),
      makeAcc('a4', 50, { loggedOut: true, status: 'logged-out' }),
    ];
    let inFlight = 0;
    let maxInFlight = 0;
    const refreshedIds: string[] = [];
    const store = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:1',
      createEventSource: (u) => new NoopES(u),
      createClient: () => ({
        listAntigravityAccounts: async () => makeSnap(accounts),
        refreshAntigravityAccountUsage: async (id: string) => {
          refreshedIds.push(id);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          if (id === 'a2') {
            const verified = makeAcc('a2', 50, { verificationRequired: true, status: 'verification-required', lastError: '#3501' });
            return { account: verified, snapshot: makeSnap(accounts) };
          }
          if (id === 'a3') throw new Error('timeout');
          if (id === 'a-paused') {
            const pausedAcc = makeAcc('a-paused', 85, { paused: true, status: 'paused' });
            return { account: pausedAcc, snapshot: makeSnap(accounts) };
          }
          const okAcc = makeAcc('a1', 99);
          return { account: okAcc, snapshot: makeSnap(accounts) };
        },
      }) as never,
    });
    await store.loadAntigravityAccounts!();
    const summary = await store.refreshAllAntigravityAccountsUsage!(2);
    assert.equal(maxInFlight <= 2, true);
    assert.equal(refreshedIds.includes('a-paused'), true);
    assert.equal(refreshedIds.includes('a4'), false);
    assert.deepEqual(summary, { total: 4, succeeded: 2, failed: 1, verificationRequired: 1 });
    assert.equal(store.getState().agyAccounts.find((a) => a.id === 'a-paused')?.quotaGroups[0]?.buckets[0]?.remainingPercent, 85);
    assert.deepEqual(store.getState().agyRefreshingAccountIds, []);
  });

  it('refreshAllAgyAccountsUsage defaults batch concurrency to 2 when omitted', async () => {
    const accounts = [makeAcc('a1', 50), makeAcc('a2', 50), makeAcc('a3', 50), makeAcc('a4', 50)];
    let state = { agyAccounts: accounts, agyRefreshingAccountIds: [] as string[] };
    let inFlight = 0;
    let maxInFlight = 0;
    const fakeRt = {
      getState: () => state as never,
      setState: (updater: (prev: typeof state) => typeof state) => { state = updater(state); },
      getClient: () => ({
        refreshAntigravityAccountUsage: async (id: string) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          return { account: makeAcc(id, 95), snapshot: makeSnap(accounts) };
        },
      }) as never,
    };
    const summary = await refreshAllAgyAccountsUsage(fakeRt as never, () => {});
    assert.equal(maxInFlight, 2);
    assert.deepEqual(summary, { total: 4, succeeded: 4, failed: 0, verificationRequired: 0 });
  });

  it('ComposerAskQuestionDock guards settled Path B when a live ask_question ticket already resolved for the turn', () => {
    const dockSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/composer/ComposerAskQuestionDock.tsx'), 'utf8');
    assert.match(dockSrc, /hasResolvedAskTicketForLatestTurn/);
  });
});
