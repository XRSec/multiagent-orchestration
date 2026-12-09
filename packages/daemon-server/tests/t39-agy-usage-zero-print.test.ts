/**
 * Purpose: T39 Slice 1 tests for native `agy usage --json` probe and zero-`-p` source invariant.
 * Context: Verifies spawn arguments (`['usage', '--json']`), closed stdin, absolute HOME resolution, JSON/NDJSON parsing, and production source invariants.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t39-agy-usage-zero-print.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/engines/agy-account-usage.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildAgyUsageSpawnEnv,
  parseAgyUsageJson,
  probeAgyUsage,
} from '../src/engines/agy-account-usage.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t39-usage-'));
  tempDirs.push(dir);
  return dir;
}

function collectTsFiles(rootDir: string): string[] {
  const files: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        files.push(fullPath);
      }
    }
  }
  return files.sort();
}

function stripBlockCommentsAndGetCodeLines(source: string): string[] {
  const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return withoutBlockComments
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('//') && !line.startsWith('*'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T39 Slice 1: Native `agy usage --json` Probe & Zero-`-p` Source Invariant', () => {
  it('invokes `usage --json` with closed stdin, resolves relative HOME, and parses single-object JSON', async () => {
    const root = createTempDir();
    const argsLog = path.join(root, 'args.log');
    const homeLog = path.join(root, 'home.log');
    const mockAgy = path.join(root, 'mock-agy');

    const singleObjectPayload = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.746,
                  reset_time: '2026-12-08T10:00:00Z',
                },
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.912,
                  reset_time: '2026-12-14T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });

    fs.writeFileSync(
      mockAgy,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > "${argsLog}"`,
        `printf '%s' "$HOME" > "${homeLog}"`,
        'IFS= read -r _stdin_line || true',
        `printf '%s\\n' '${singleObjectPayload}'`,
      ].join('\n'),
      { mode: 0o755 },
    );

    const relativeHome = './relative-agy-home';
    const expectedHome = path.resolve(relativeHome);
    const result = await probeAgyUsage(mockAgy, { HOME: relativeHome });

    assert.equal(result.ok, true);
    assert.equal(result.quotaGroups.length, 1);
    assert.equal(result.quotaGroups[0]?.groupName, 'Gemini Models');
    assert.equal(result.quotaGroups[0]?.buckets[0]?.remainingPercent, 75);
    assert.equal(result.quotaGroups[0]?.buckets[1]?.remainingPercent, 91);

    const invokedArgs = fs.readFileSync(argsLog, 'utf8').trim().split('\n');
    assert.deepEqual(invokedArgs, ['usage', '--json']);
    assert.equal(invokedArgs.includes('-p'), false);
    assert.equal(invokedArgs.includes('--print'), false);

    const loggedHome = fs.readFileSync(homeLog, 'utf8');
    assert.equal(path.isAbsolute(loggedHome), true);
    assert.equal(loggedHome, expectedHome);

    const normalizedEnv = buildAgyUsageSpawnEnv({ HOME: relativeHome });
    assert.equal(normalizedEnv.HOME, expectedHome);

    const failingAgy = path.join(root, 'mock-agy-fail');
    fs.writeFileSync(failingAgy, '#!/bin/sh\necho "usage failed" >&2\nexit 1\n', { mode: 0o755 });
    const failRes = await probeAgyUsage(failingAgy);
    assert.equal(failRes.ok, false);
    assert.match(failRes.error ?? '', /usage --json/);
    assert.doesNotMatch(failRes.error ?? '', /(^|\s)(-p|--print)(\s|$)/);
  });

  it('parses both single-object `agy usage --json` output and legacy NDJSON/stream-json lines', () => {
    const singleJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Claude and GPT models',
              buckets: [{ window: '5h', remaining_fraction: 0.55, reset_time: '2026-12-08T12:00:00Z' }],
            },
          ],
        },
      },
    });
    const singleGroups = parseAgyUsageJson(singleJson);
    assert.equal(singleGroups.length, 1);
    assert.equal(singleGroups[0]?.groupName, 'Claude and GPT models');
    assert.equal(singleGroups[0]?.buckets[0]?.remainingPercent, 55);

    const ndjson = [
      JSON.stringify({ event: 'thread_started', thread_id: 't-1' }),
      JSON.stringify({
        event: 'command_result',
        command: {
          name: 'usage',
          data: {
            groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.25 }] }],
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.88 }] }],
            },
          },
        },
      }),
    ].join('\n');
    const ndjsonGroups = parseAgyUsageJson(ndjson);
    assert.equal(ndjsonGroups.length, 1);
    assert.equal(ndjsonGroups[0]?.groupName, 'Gemini Models');
    assert.equal(ndjsonGroups[0]?.buckets[0]?.remainingPercent, 88);
  });

  it('enforces zero production spawns of `agy` with `-p` or `--print` across agent-bridge and daemon-server', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const scanRoots = [
      path.join(repoRoot, 'packages/agent-bridge/src'),
      path.join(repoRoot, 'packages/daemon-server/src'),
    ];

    const violations: string[] = [];
    const usagePrintPattern = /['"](?:-p|--print)['"]\s*,\s*['"]\/usage['"]/;
    const agyPrintSpawnPattern =
      /(?:\bspawn\w*\s*\([^;\n]*\bagy\b|\bexec(?:File)?(?:Sync)?\s*\([^;\n]*\bagy\b|['"`]agy['"`][^;\n]*)(?:[^;\n]*?)(?:['"]-p['"]|['"]--print['"]|\s-p\b|\s--print\b)/i;

    for (const rootDir of scanRoots) {
      for (const filePath of collectTsFiles(rootDir)) {
        const relPath = path.relative(repoRoot, filePath);
        const content = fs.readFileSync(filePath, 'utf8');
        const codeLines = stripBlockCommentsAndGetCodeLines(content);
        const isAgyFile = path.basename(filePath).toLowerCase().includes('agy');

        for (const line of codeLines) {
          if (usagePrintPattern.test(line)) {
            violations.push(`${relPath}: forbidden '-p'/'--print' + '/usage' pattern: ${line}`);
          }
          if (agyPrintSpawnPattern.test(line)) {
            violations.push(`${relPath}: forbidden agy spawn with -p/--print: ${line}`);
          }
          if (isAgyFile && /\b(?:spawn|exec|execFile)\b/.test(line) && /['"](?:-p|--print)['"]/.test(line)) {
            violations.push(`${relPath}: agy module spawn/exec passes -p/--print: ${line}`);
          }
        }
      }
    }

    assert.deepEqual(violations, []);
  });
});
