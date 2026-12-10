/**
 * Purpose: Comprehensive Track T80 unit, subprocess, wiring, and AST-budget tests for safe `rm` & `rmdir` CLI and PATH shims.
 * Context: Verifies arg parsing, protected-path refusals, symlink isolation, `{ glob: false }`, headless fallbacks, PATH merging, and budget compliance.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t80-safe-rm-shim.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript, ../src/orchestrator/*.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import ts from 'typescript';
import type {
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { mergePrimaryCliTakeoverEnv } from '../src/orchestrator/cli-takeover-shim.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import {
  isProtectedPath,
  parseRmArgs,
  parseRmdirArgs,
  runSafeRm,
  runSafeRmdir,
  stripTrailingSlashes,
} from '../src/orchestrator/safe-rm-cli.ts';
import {
  materializeSafeRmShim,
  mergeSafeRmShimEnv,
  prependPathDir,
} from '../src/orchestrator/safe-rm-shim.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: (s: string) => { out += s; },
    stderr: (s: string) => { err += s; },
    getOut: () => out,
    getErr: () => err,
  };
}

function runProcess(
  command: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('T80 argument parsing and path normalization', () => {
  it('parses rm flags, combined short flags, long flags, -- separator, and invalid options', () => {
    assert.deepEqual(parseRmArgs(['-rf', '-v', '--dir', 'a.txt', 'b/']), {
      recursive: true,
      force: true,
      dir: true,
      verbose: true,
      targets: ['a.txt', 'b/'],
      showHelp: false,
      showVersion: false,
    });
    assert.deepEqual(parseRmArgs(['-RiI', '--interactive=never', '--one-file-system', '--preserve-root=all', '--no-preserve-root', '--', '-weird-file', '-']), {
      recursive: true,
      force: false,
      dir: false,
      verbose: false,
      targets: ['-weird-file', '-'],
      showHelp: false,
      showVersion: false,
    });
    assert.equal(parseRmArgs(['--help']).showHelp, true);
    assert.equal(parseRmArgs(['--version']).showVersion, true);
    assert.equal(parseRmArgs(['-rvz', 'foo']).invalidOption, 'z');
    assert.equal(parseRmArgs(['--bogus', 'foo']).invalidOption, '--bogus');
  });

  it('parses rmdir flags, combined short flags, -- separator, and invalid options', () => {
    assert.deepEqual(parseRmdirArgs(['-pv', '--ignore-fail-on-non-empty', '--', '-dir']), {
      parents: true,
      ignoreFailOnNonEmpty: true,
      verbose: true,
      targets: ['-dir'],
      showHelp: false,
      showVersion: false,
    });
    assert.equal(parseRmdirArgs(['-h']).showHelp, true);
    assert.equal(parseRmdirArgs(['--version']).showVersion, true);
    assert.equal(parseRmdirArgs(['-px']).invalidOption, 'x');
    assert.equal(parseRmdirArgs(['--nope']).invalidOption, '--nope');
  });

  it('strips trailing slashes while preserving POSIX, Windows drive, and UNC roots', () => {
    assert.equal(stripTrailingSlashes('/'), '/');
    assert.equal(stripTrailingSlashes('///'), '/');
    assert.equal(stripTrailingSlashes('C:\\'), 'C:\\');
    assert.equal(stripTrailingSlashes('C:/'), 'C:/');
    assert.equal(stripTrailingSlashes('C:\\\\\\'), 'C:\\');
    assert.equal(stripTrailingSlashes('\\\\server\\share\\'), '\\\\server\\share');
    assert.equal(stripTrailingSlashes('link-dir/'), 'link-dir');
    assert.equal(stripTrailingSlashes('/tmp/link-dir///'), '/tmp/link-dir');
  });

  it('refuses protected paths and allows normal subpaths', () => {
    const protectedCases: Array<[string, string?]> = [
      ['/'],
      ['///'],
      ['C:\\'],
      ['C:/'],
      ['\\\\server\\share\\'],
      ['.'],
      ['..'],
      ['', ''],
      ['/tmp/work', '.'],
      ['/tmp/work', './'],
      ['/tmp/work', '..'],
      ['/tmp/work/.'],
      ['/tmp/work/..'],
      ['C:\\work\\..'],
      [os.homedir()],
      ['/System'],
      ['/Applications'],
      ['/usr'],
      ['/bin'],
      ['/sbin'],
      ['/etc'],
      ['/var'],
      ['/Library'],
      ['C:\\Windows'],
      ['c:/windows/'],
      ['C:\\Program Files'],
      ['c:\\program files (x86)\\'],
    ];
    for (const [target, raw] of protectedCases) {
      assert.equal(isProtectedPath(target, raw), true, `Expected protected: ${target} (${raw ?? ''})`);
    }
    assert.equal(isProtectedPath(path.join(os.homedir(), 'safe-subfile.txt')), false);
    assert.equal(isProtectedPath(path.join(os.tmpdir(), 't80-ok', 'file.txt')), false);
    assert.equal(isProtectedPath('/tmp/dir/.hidden'), false);
    assert.equal(isProtectedPath('C:\\Users\\dev\\project\\file.txt'), false);
  });
});

describe('T80 runSafeRm symlink isolation, glob safety, and fallbacks', () => {
  it('unlinks directory symlink WITHOUT following target both without and with trailing slash', async () => {
    const work = makeTempDir('t80-symlink-');
    const realDir = path.join(work, 'real-dir');
    const realFile = path.join(realDir, 'keep.txt');
    fs.mkdirSync(realDir);
    fs.writeFileSync(realFile, 'precious', 'utf8');

    const linkNoSlash = path.join(work, 'link-one');
    const linkWithSlash = path.join(work, 'link-two');
    fs.symlinkSync(realDir, linkNoSlash, 'dir');
    fs.symlinkSync(realDir, linkWithSlash, 'dir');

    const trashed: Array<{ paths: readonly string[]; glob: boolean }> = [];
    const fallbacks: string[] = [];
    const io = captureIo();

    const code1 = await runSafeRm(['-rf', '-v', 'link-one'], {
      cwd: work,
      trashFn: async (paths, opts) => { trashed.push({ paths, glob: opts.glob }); },
      fallbackRm: (t) => { fallbacks.push(t); },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code1, 0);
    assert.equal(fs.existsSync(linkNoSlash), false);

    const code2 = await runSafeRm(['-rf', '-v', 'link-two/'], {
      cwd: work,
      trashFn: async (paths, opts) => { trashed.push({ paths, glob: opts.glob }); },
      fallbackRm: (t) => { fallbacks.push(t); },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code2, 0);
    assert.equal(fs.existsSync(linkWithSlash), false);
    assert.equal(trashed.length, 0);
    assert.equal(fallbacks.length, 0);
    assert.equal(fs.readFileSync(realFile, 'utf8'), 'precious');
    assert.match(io.getOut(), /unlinked 'link-one'/);
    assert.match(io.getOut(), /unlinked 'link-two\/'/);
  });

  it('unlinks broken symlinks directly without calling trashFn', async () => {
    const work = makeTempDir('t80-broken-link-');
    const broken = path.join(work, 'broken-link');
    fs.symlinkSync(path.join(work, 'does-not-exist'), broken);
    let trashCalled = false;
    const io = captureIo();
    const code = await runSafeRm(['broken-link'], {
      cwd: work,
      trashFn: async () => { trashCalled = true; },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0);
    assert.equal(trashCalled, false);
    assert.throws(() => fs.lstatSync(broken), { code: 'ENOENT' });
  });

  it('calls trashFn with { glob: false } and preserves literal bracket filenames', async () => {
    const work = makeTempDir('t80-glob-');
    const bracketFile = path.join(work, 'file[1].txt');
    const siblingFile = path.join(work, 'file1.txt');
    fs.writeFileSync(bracketFile, 'a', 'utf8');
    fs.writeFileSync(siblingFile, 'b', 'utf8');

    const calls: Array<{ paths: readonly string[]; glob: boolean }> = [];
    const io = captureIo();
    const code = await runSafeRm(['-v', 'file[1].txt'], {
      cwd: work,
      trashFn: async (paths, opts) => {
        calls.push({ paths, glob: opts.glob });
        for (const p of paths) fs.rmSync(p);
      },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0);
    assert.deepEqual(calls, [{ paths: [bracketFile], glob: false }]);
    assert.equal(fs.existsSync(bracketFile), false);
    assert.equal(fs.existsSync(siblingFile), true);
    assert.match(io.getOut(), /trashed 'file\[1\]\.txt'/);
  });

  it('handles missing files, directory flags (-r/-d), protected paths (-f), and headless trash fallback', async () => {
    const work = makeTempDir('t80-matrix-');
    const emptyDir = path.join(work, 'empty-dir');
    const fullDir = path.join(work, 'full-dir');
    const regularFile = path.join(work, 'doc.txt');
    fs.mkdirSync(emptyDir);
    fs.mkdirSync(fullDir);
    fs.writeFileSync(path.join(fullDir, 'inside.txt'), 'x', 'utf8');
    fs.writeFileSync(regularFile, 'hello', 'utf8');

    const ioMissing = captureIo();
    assert.equal(await runSafeRm(['nope.txt'], { cwd: work, stderr: ioMissing.stderr }), 1);
    assert.match(ioMissing.getErr(), /No such file or directory/);
    assert.equal(await runSafeRm(['-f', 'nope.txt'], { cwd: work, stderr: ioMissing.stderr }), 0);

    const ioDirErr = captureIo();
    assert.equal(await runSafeRm(['empty-dir'], { cwd: work, stderr: ioDirErr.stderr }), 1);
    assert.match(ioDirErr.getErr(), /Is a directory/);

    assert.equal(await runSafeRm(['-d', 'full-dir'], { cwd: work, stderr: ioDirErr.stderr }), 1);
    assert.match(ioDirErr.getErr(), /Directory not empty/);

    const trashedDirs: string[] = [];
    assert.equal(await runSafeRm(['-d', 'empty-dir'], {
      cwd: work,
      trashFn: async (paths) => { trashedDirs.push(...paths); },
    }), 0);
    assert.deepEqual(trashedDirs, [emptyDir]);

    const ioProtected = captureIo();
    let fallbackCalled = false;
    assert.equal(await runSafeRm(['-rf', '/', '.'], {
      cwd: work,
      trashFn: async () => { throw new Error('no trash'); },
      fallbackRm: () => { fallbackCalled = true; },
      stderr: ioProtected.stderr,
    }), 1);
    assert.equal(fallbackCalled, false);
    assert.match(ioProtected.getErr(), /refusing to remove protected path/);

    const fallbackHits: Array<{ target: string; isDir: boolean }> = [];
    assert.equal(await runSafeRm(['-rf', 'doc.txt', 'full-dir'], {
      cwd: work,
      trashFn: async () => { throw new Error('headless no D-Bus'); },
      fallbackRm: (target, isDir) => {
        fallbackHits.push({ target, isDir });
        fs.rmSync(target, { recursive: true, force: true });
      },
    }), 0);
    assert.deepEqual(fallbackHits, [
      { target: regularFile, isDir: false },
      { target: fullDir, isDir: true },
    ]);
    assert.equal(fs.existsSync(regularFile), false);
    assert.equal(fs.existsSync(fullDir), false);
  });
});

describe('T80 runSafeRmdir semantics', () => {
  it('rejects directory symlinks, handles empty vs non-empty, and prunes -p parents safely', async () => {
    const work = makeTempDir('t80-rmdir-');
    const targetDir = path.join(work, 'target-dir');
    const keepFile = path.join(targetDir, 'keep.txt');
    fs.mkdirSync(targetDir);
    fs.writeFileSync(keepFile, 'stay', 'utf8');
    const dirLink = path.join(work, 'dir-link');
    fs.symlinkSync(targetDir, dirLink, 'dir');

    const ioLink = captureIo();
    assert.equal(await runSafeRmdir(['dir-link/'], { cwd: work, stderr: ioLink.stderr }), 1);
    assert.match(ioLink.getErr(), /Not a directory/);
    assert.equal(fs.lstatSync(dirLink).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(keepFile, 'utf8'), 'stay');

    const nonEmpty = path.join(work, 'non-empty');
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, 'a'), '1', 'utf8');
    const ioNonEmpty = captureIo();
    assert.equal(await runSafeRmdir(['non-empty'], { cwd: work, stderr: ioNonEmpty.stderr }), 1);
    assert.match(ioNonEmpty.getErr(), /Directory not empty/);
    assert.equal(await runSafeRmdir(['--ignore-fail-on-non-empty', 'non-empty'], { cwd: work }), 0);

    const nested = path.join(work, 'a', 'b', 'c');
    fs.mkdirSync(nested, { recursive: true });
    const trashedOrder: Array<{ paths: readonly string[]; glob: boolean }> = [];
    const ioParents = captureIo();
    const code = await runSafeRmdir(['-pv', 'a/b/c'], {
      cwd: work,
      trashFn: async (paths, opts) => {
        trashedOrder.push({ paths, glob: opts.glob });
        for (const p of paths) fs.rmdirSync(p);
      },
      stdout: ioParents.stdout,
      stderr: ioParents.stderr,
    });
    assert.equal(code, 0);
    assert.deepEqual(trashedOrder, [
      { paths: [path.join(work, 'a', 'b', 'c')], glob: false },
      { paths: [path.join(work, 'a', 'b')], glob: false },
      { paths: [path.join(work, 'a')], glob: false },
    ]);
    assert.equal(fs.existsSync(work), true);
    assert.equal(fs.existsSync(path.join(work, 'a')), false);
  });
});

describe('T80 shim materialization, PATH deduplication, and orchestrator wiring', () => {
  it('materializes executable rm/rmdir and .cmd wrappers idempotently and executes real subprocesses', async () => {
    const stateDir = makeTempDir('t80-shim-state-');
    const workDir = makeTempDir('t80-shim-work-');
    const first = materializeSafeRmShim(stateDir);
    assert.equal(fs.existsSync(first.rmPath), true);
    assert.equal(fs.existsSync(first.rmCmdPath), true);
    assert.equal(fs.existsSync(first.rmdirPath), true);
    assert.equal(fs.existsSync(first.rmdirCmdPath), true);
    assert.equal(fs.readFileSync(first.rmCmdPath, 'utf8'), '@echo off\r\nnode "%~dp0rm" %*\r\n');
    assert.equal(fs.readFileSync(first.rmdirCmdPath, 'utf8'), '@echo off\r\nnode "%~dp0rmdir" %*\r\n');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(first.rmPath).mode & 0o777, 0o755);
      assert.equal(fs.statSync(first.rmdirPath).mode & 0o777, 0o755);
    }
    const mtime = fs.statSync(first.rmPath).mtimeMs;
    materializeSafeRmShim(stateDir);
    assert.equal(fs.statSync(first.rmPath).mtimeMs, mtime);

    const env = { ...process.env, ...mergeSafeRmShimEnv({ stateDir }) };
    const rmMissing = await runProcess(first.rmPath, ['-f', 'does-not-exist'], { cwd: workDir, env });
    assert.equal(rmMissing.code, 0, rmMissing.stderr);
    const rmVer = await runProcess(first.rmPath, ['--version'], { cwd: workDir, env });
    assert.equal(rmVer.code, 0, rmVer.stderr);
    assert.match(rmVer.stdout, /safe-rm/);
    const rmdirVer = await runProcess(first.rmdirPath, ['--version'], { cwd: workDir, env });
    assert.equal(rmdirVer.code, 0, rmdirVer.stderr);
    assert.match(rmdirVer.stdout, /safe-rmdir/);
  });

  it('preserves Windows Path casing & deduplicates entries in prependPathDir', () => {
    const winEnv = prependPathDir(
      { CUSTOM: '1' },
      'C:\\mbot\\shims',
      { Path: 'C:\\Windows\\System32;c:\\mbot\\shims\\;C:\\Tools' },
      { platform: 'win32', delimiter: ';' },
    );
    assert.equal('PATH' in winEnv, false);
    assert.equal(winEnv.Path, 'C:\\mbot\\shims;C:\\Windows\\System32;C:\\Tools');
    assert.equal(winEnv.CUSTOM, '1');

    const posixEnv = prependPathDir(
      { PATH: '/opt/shims:/usr/bin:/opt/shims/' },
      '/opt/shims',
      {},
      { platform: 'linux', delimiter: ':' },
    );
    assert.equal(posixEnv.PATH, '/opt/shims:/usr/bin');
  });

  it('wires shim PATH into mergePrimaryCliTakeoverEnv (with & without daemonPort) and ManagedHarnessManager', async () => {
    const stateDir = makeTempDir('t80-wire-state-');
    const workDir = makeTempDir('t80-wire-work-');
    const expectedShimDir = path.join(stateDir, 'runtime', 'cli-shims');

    const withoutPort = mergePrimaryCliTakeoverEnv({
      stateDir,
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'default',
      extraEnv: { KEEP: 'yes' },
    });
    assert.ok(withoutPort?.PATH?.startsWith(expectedShimDir));
    assert.equal(withoutPort?.KEEP, 'yes');

    const withPort = mergePrimaryCliTakeoverEnv({
      stateDir,
      daemonPort: 4512,
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'default',
    });
    assert.ok(withPort?.PATH?.startsWith(expectedShimDir));
    assert.equal(withPort?.MBOT_DAEMON_PORT, '4512');

    const sqliteStore = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqliteStore.close());
    const managedStore = new ManagedHarnessStore(sqliteStore.db);
    const openRequests: OpenPartnerSessionRequest[] = [];

    const fakeBroker: SessionRunnerBrokerClient = {
      async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
        openRequests.push(request);
        const sessionId = request.daemonSessionId ?? 'sess-t80';
        const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
        return {
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: request.artifact.harness,
          snapshot: request.artifact.snapshot,
          getState: () => ({
            sessionId, partnerId: request.artifact.partnerId, harness: request.artifact.harness,
            cwd: request.cwd, state: 'idle', latestSeq: 0,
            runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
            driftDetected: false, updatedAt: new Date().toISOString(),
          }),
          async sendPrompt({ turnId }) {
            const tid = turnId ?? 'turn-1';
            for (const fn of listeners) {
              fn({
                kind: 'turn_completed', seq: 1, sessionId, partnerId: request.artifact.partnerId,
                timestamp: new Date().toISOString(), turnId: tid, stopReason: 'end_turn',
              });
            }
            return { turnId: tid };
          },
          async steer() { return { outcome: 'injected' }; },
          async respondPermission() {},
          async updateSessionConfig() {},
          async abort() {},
          async close() {},
          subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
        };
      },
      async attachSession() { throw new Error('unused'); },
      async listSessions() { return []; },
      async closeClientOnly() {},
      async shutdownBroker() {},
    } as unknown as SessionRunnerBrokerClient;

    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: workDir,
      stateDir,
      getBrokerClient: async () => fakeBroker,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: ev.timestamp ?? new Date().toISOString(), ...ev }),
    });
    await manager.spawnManagedHarness({
      parentConversationId: 'conv-t80',
      harness: 'claude-code',
      prompt: 'hi',
      wait: true,
    });
    assert.equal(openRequests.length, 1);
    const childPath = openRequests[0]?.extraEnv?.PATH ?? '';
    assert.equal(childPath.startsWith(expectedShimDir), true, `Expected child PATH to start with ${expectedShimDir}, got: ${childPath}`);
  });
});

function countLines(filePath: string): number {
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).length;
}

function measureFunctionComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (cur: ts.Node) => {
    if (
      ts.isIfStatement(cur) || ts.isForStatement(cur) || ts.isForInStatement(cur)
      || ts.isForOfStatement(cur) || ts.isWhileStatement(cur) || ts.isDoStatement(cur)
      || ts.isCaseClause(cur) || ts.isCatchClause(cur) || ts.isConditionalExpression(cur)
    ) cc += 1;
    if (ts.isBinaryExpression(cur) && (
      cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      || cur.operatorToken.kind === ts.SyntaxKind.BarBarToken
      || cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    )) cc += 1;
    ts.forEachChild(cur, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

describe('T80 structural and safety budget guardrails', () => {
  it('enforces line budgets, function length <= 50L, CC <= 10, zero enum, and zero machine-specific home paths', () => {
    const orchestratorDir = path.resolve(import.meta.dirname, '..', 'src', 'orchestrator');
    const strictAstFiles = [
      { name: 'safe-rm-cli.ts', maxLines: 400 },
      { name: 'safe-rm-shim.ts', maxLines: 160 },
    ];
    const modifiedFiles = [
      { name: 'cli-takeover-shim.ts', maxLines: 500 },
      { name: 'managed-harness-helpers.ts', maxLines: 500 },
      { name: 'managed-harness-manager.ts', maxLines: 500 },
      { name: 'index.ts', maxLines: 500 },
    ];

    for (const spec of [...strictAstFiles, ...modifiedFiles]) {
      const fullPath = path.join(orchestratorDir, spec.name);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const lines = countLines(fullPath);
      assert.ok(lines <= spec.maxLines, `${spec.name} exceeded line budget: ${lines} > ${spec.maxLines}`);
      assert.equal(raw.includes('/Users/'), false, `${spec.name} must not contain machine-specific /Users/ path`);
      const sf = ts.createSourceFile(fullPath, raw, ts.ScriptTarget.Latest, true);
      const checkAst = (node: ts.Node) => {
        assert.equal(ts.isEnumDeclaration(node), false, `${spec.name} must not use TypeScript enum`);
        if (strictAstFiles.some((s) => s.name === spec.name)
          && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))) {
          const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = endLine - startLine + 1;
          assert.ok(fnLines <= 50, `${spec.name} function exceeded 50L: ${fnLines}L`);
          const cc = measureFunctionComplexity(node);
          assert.ok(cc <= 10, `${spec.name} function exceeded CC 10: CC=${cc}`);
        }
        ts.forEachChild(node, checkAst);
      };
      ts.forEachChild(sf, checkAst);
    }
  });
});
