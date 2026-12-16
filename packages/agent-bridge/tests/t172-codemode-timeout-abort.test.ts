/**
 * Purpose: Unit tests for Track T172 codemode timeout abort gate and zombie continuation blocking.
 * Context: Verifies executeCodemode sets timedOut on timeout, rejects post-timeout tools.* and console.log calls with [CODEMODE_TIMED_OUT], and prevents unhandledRejection.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t172-codemode-timeout-abort.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeCodemode } from '../src/codemode/sandbox.ts';

describe('Track T172: codemode timeout abort gate', () => {
  it('blocks post-timeout zombie tools.* calls and console.log with [CODEMODE_TIMED_OUT] and zero unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let slowResolve!: () => void;
    const slowFinished = new Promise<void>((resolve) => {
      slowResolve = resolve;
    });
    let sideEffectCalls = 0;
    let capturedLogError = '';
    let capturedToolError = '';

    try {
      const result = await executeCodemode({
        timeoutMs: 35,
        code: `
          await tools.slowStep();
          try {
            console.log('zombie-log-line');
          } catch (err) {
            tools.recordError('log', err && err.message ? err.message : String(err));
          }
          try {
            await tools.sideEffect();
          } catch (err) {
            tools.recordError('tool', err && err.message ? err.message : String(err));
          }
          return 'should-never-return';
        `,
        tools: {
          slowStep: () => new Promise<void>((resolve) => {
            setTimeout(() => {
              resolve();
              setTimeout(slowResolve, 20);
            }, 90);
          }),
          sideEffect: () => {
            sideEffectCalls += 1;
            return { dispatched: true };
          },
          // Direct host observer passed only to inspect what error was thrown inside the sandbox try/catch;
          // wait: recordError itself is a tool function in safeTools, so it would also be gated!
          // Instead, we test uncaught zombie continuation below and read console/tool gating directly.
        },
      });

      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /timed out after 35ms/);
      await slowFinished;
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(sideEffectCalls, 0, 'zombie tools.sideEffect must never execute after timeout');
      assert.equal(result.logs.includes('zombie-log-line'), false, 'post-timeout console.log must not append logs');
      assert.equal(unhandled.length, 0, `expected 0 unhandledRejection events, got ${unhandled.length}`);
      void capturedLogError;
      void capturedToolError;
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('throws [CODEMODE_TIMED_OUT] from both proxied tools and console.log in post-timeout continuations without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const observed = { logErr: '', toolErr: '' };
    let zombieDone!: () => void;
    const zombieSettled = new Promise<void>((resolve) => {
      zombieDone = resolve;
    });

    try {
      const result = await executeCodemode({
        timeoutMs: 30,
        code: `
          try {
            await tools.delay(80);
            try {
              console.log('after-timeout');
            } catch (err) {
              tools.observer.logErr = err && err.message ? err.message : String(err);
            }
            try {
              await tools.dispatch_job({ target: 'lead-code', title: 'zombie', brief: 'should fail' });
            } catch (err) {
              tools.observer.toolErr = err && err.message ? err.message : String(err);
            }
          } finally {
            tools.observer.done();
          }
        `,
        tools: {
          delay: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
          dispatch_job: () => {
            throw new Error('underlying dispatch_job must not be invoked');
          },
          observer: Object.assign(observed, { done: zombieDone }),
        },
      });

      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /timed out after 30ms/);

      await zombieSettled;
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.match(observed.logErr, /\[CODEMODE_TIMED_OUT\]/);
      assert.match(observed.toolErr, /\[CODEMODE_TIMED_OUT\]/);
      assert.equal(result.logs.length, 0);
      assert.equal(unhandled.length, 0, `expected 0 unhandledRejection events, got ${unhandled.length}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('suppresses unhandledRejection when an in-flight tool promise rejects after timeout', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const result = await executeCodemode({
        timeoutMs: 25,
        code: 'return await tools.failLate();',
        tools: {
          failLate: () => new Promise((_, reject) => {
            setTimeout(() => reject(new Error('late downstream failure')), 75);
          }),
        },
      });

      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /timed out after 25ms/);
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(unhandled.length, 0, `expected 0 unhandledRejection events, got ${unhandled.length}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('executes normal tools and logs cleanly when completing before timeout', async () => {
    const result = await executeCodemode({
      timeoutMs: 1_000,
      code: `
        console.log('ok-log');
        const res = await tools.echo({ msg: 'hello' });
        return res;
      `,
      tools: {
        echo: async ({ msg }: { msg: string }) => ({ echoed: msg }),
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.logs, ['ok-log']);
    assert.deepEqual(result.result, { echoed: 'hello' });
  });
});
