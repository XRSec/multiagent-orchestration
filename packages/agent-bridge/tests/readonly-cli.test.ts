/**
 * Purpose: Unit and Meta-MCP integration tests for Track T22 Pillar C scoped read-only CLI executor.
 * Context: Verifies allowlisted git/fs/node tools/scripts commands, strict [READONLY_CLI_DENIED] rejections, and CodemodeToolsApi wiring.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/readonly-cli.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, erasableSyntaxOnly TS) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  MbotRuntimeMcpServer,
  createCodemodeToolsApi,
  createDefaultBuiltInArtifact,
  executeCodemode,
  executeReadonlyCli,
  validateReadonlyCliCommand,
} from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-readonly-cli-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'line1\nline2\nline3\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'tools', 'probe.mjs'),
    'console.log(JSON.stringify({ ok: true, argv: process.argv.slice(2) }));\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'scripts', 'check.mjs'),
    'console.log("script-ok");\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'console.log("not-allowed");\n', 'utf8');
  return dir;
}

describe('readonly-cli validator and executor', () => {
  it('allows read-only inspection binaries (wc, ls, stat, head, tail, cat, grep, find) without shell', async () => {
    const ws = createTempWorkspace();

    const wcRes = await executeReadonlyCli({ command: 'wc', args: ['-l', 'README.md'], cwd: ws, workspaceRoot: ws });
    assert.equal(wcRes.ok, true);
    assert.match(wcRes.stdout, /\b3\b/);

    const lsRes = await executeReadonlyCli({ command: 'ls', args: ['-1'], cwd: ws, workspaceRoot: ws });
    assert.equal(lsRes.ok, true);
    assert.match(lsRes.stdout, /README\.md/);

    const headRes = await executeReadonlyCli({ command: 'head', args: ['-n', '1', 'README.md'], cwd: ws, workspaceRoot: ws });
    assert.equal(headRes.ok, true);
    assert.equal(headRes.stdout.trim(), 'line1');

    const findRes = await executeReadonlyCli({
      command: 'find',
      args: ['.', '-maxdepth', '2', '-type', 'f'],
      cwd: ws,
      workspaceRoot: ws,
    });
    assert.equal(findRes.ok, true);
    assert.match(findRes.stdout, /tools\/probe\.mjs/);
  });

  it('allows read-only git subcommands and rejects mutating git commands/flags', async () => {
    const ws = createTempWorkspace();
    execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['add', 'README.md'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });

    const statusRes = await executeReadonlyCli({ command: 'git', args: ['status', '--short'], cwd: ws, workspaceRoot: ws });
    assert.equal(statusRes.ok, true);

    const logRes = await executeReadonlyCli({ command: 'git', args: ['log', '-n', '1', '--oneline'], cwd: ws, workspaceRoot: ws });
    assert.equal(logRes.ok, true);
    assert.match(logRes.stdout, /init/);

    const branchList = await executeReadonlyCli({ command: 'git', args: ['branch', '--list'], cwd: ws, workspaceRoot: ws });
    assert.equal(branchList.ok, true);

    const tagList = await executeReadonlyCli({ command: 'git', args: ['tag', '--list'], cwd: ws, workspaceRoot: ws });
    assert.equal(tagList.ok, true);

    for (const badArgs of [
      ['push'],
      ['commit', '-m', 'hack'],
      ['branch', '-D', 'main'],
      ['branch', 'new-branch'],
      ['branch', '--', 'evil-branch'],
      ['tag', 'v1.0.0'],
      ['tag', '--', 'evil-tag'],
      ['tag', '-d', 'v1.0.0'],
      ['-c', 'core.sshCommand=id', 'status'],
      ['--exec-path=/tmp', 'status'],
      ['-C', '..', 'status'],
      ['--git-dir=../outside', 'status'],
      ['diff', '--output=out.txt'],
      ['diff', '--no-index', '/etc/hosts', '/etc/passwd'],
    ]) {
      assert.throws(
        () => validateReadonlyCliCommand('git', badArgs, ws, ws),
        /\[READONLY_CLI_DENIED\]/,
        `Expected git ${badArgs.join(' ')} to be denied`,
      );
    }

    const branchListDoubleDash = await executeReadonlyCli({
      command: 'git',
      args: ['branch', '--list', '--', 'main'],
      cwd: ws,
      workspaceRoot: ws,
    });
    assert.equal(branchListDoubleDash.ok, true);

    // P1 #1: git diff implicit --no-index and pathspec confinement
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-readonly-git-outside-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const outsideA = path.join(outsideDir, 'a.txt');
    const outsideB = path.join(outsideDir, 'b.txt');
    fs.writeFileSync(outsideA, 'secret-a\n', 'utf8');
    fs.writeFileSync(outsideB, 'secret-b\n', 'utf8');
    fs.symlinkSync(outsideA, path.join(ws, 'escape-git-link'));

    for (const badGitArgs of [
      ['diff', outsideA, outsideB],
      ['diff', '--', outsideA, outsideB],
      ['diff', '../outside/a.txt', '../outside/b.txt'],
      ['diff', '~/a.txt', '~/b.txt'],
      ['diff', 'escape-git-link', 'README.md'],
      ['diff', '--', 'escape-git-link'],
      ['diff', '--relative=../outside'],
      ['diff', '--', ':/outside/a.txt'],
      ['status', '--', outsideA],
      ['log', '--', outsideA],
      ['ls-files', '--', outsideA],
    ]) {
      assert.throws(
        () => validateReadonlyCliCommand('git', badGitArgs, ws, ws),
        /\[READONLY_CLI_DENIED\]/,
        `Expected git ${badGitArgs.join(' ')} to be denied`,
      );
    }

    for (const okGitArgs of [
      ['diff'],
      ['diff', 'HEAD'],
      ['diff', 'HEAD~0..HEAD'],
      ['diff', '--', 'README.md'],
    ]) {
      const res = await executeReadonlyCli({ command: 'git', args: okGitArgs, cwd: ws, workspaceRoot: ws });
      assert.equal(res.ok, true, `Expected git ${okGitArgs.join(' ')} to succeed: ${res.stderr}`);
    }
    for (const okRefArgs of [
      ['diff', 'main...feature'],
      ['diff', 'abc1234'],
      ['diff', 'HEAD:README.md'],
    ]) {
      assert.equal(validateReadonlyCliCommand('git', okRefArgs, ws, ws).command, 'git');
    }
  });

  it('allows node only for scripts inside workspace tools/ or scripts/ and blocks eval/preload/traversal', async () => {
    const ws = createTempWorkspace();

    const probeRes = await executeReadonlyCli({
      command: 'node',
      args: ['tools/probe.mjs', '--flag', 'val'],
      cwd: ws,
      workspaceRoot: ws,
    });
    assert.equal(probeRes.ok, true);
    assert.deepEqual(JSON.parse(probeRes.stdout), { ok: true, argv: ['--flag', 'val'] });

    const scriptRes = await executeReadonlyCli({
      command: 'node',
      args: ['scripts/check.mjs'],
      cwd: ws,
      workspaceRoot: ws,
    });
    assert.equal(scriptRes.ok, true);
    assert.equal(scriptRes.stdout.trim(), 'script-ok');

    // Also verify repo's tools/mbot-task-reader/cli.mjs passes validation when workspaceRoot is repo root
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const validatedTaskReader = validateReadonlyCliCommand(
      'node',
      ['tools/mbot-task-reader/cli.mjs', '--help'],
      repoRoot,
      repoRoot,
    );
    assert.equal(validatedTaskReader.command, 'node');

    for (const badArgs of [
      [],
      ['-e', 'console.log(1)'],
      ['--eval=1'],
      ['-p', '1'],
      ['-r', 'node:fs', 'tools/probe.mjs'],
      ['--import', './tools/probe.mjs', 'tools/probe.mjs'],
      ['--inspect', 'tools/probe.mjs'],
      ['-c', 'tools/probe.mjs'],
      ['src/app.mjs'],
      ['../outside.mjs'],
      ['tools/../src/app.mjs'],
    ]) {
      assert.throws(
        () => validateReadonlyCliCommand('node', badArgs, ws, ws),
        /\[READONLY_CLI_DENIED\]/,
        `Expected node ${badArgs.join(' ')} to be denied`,
      );
    }
  });

  it('blocks disallowed commands, path-qualified binaries, find -exec/-delete, rg --pre, and cwd escapes', async () => {
    const ws = createTempWorkspace();

    assert.throws(() => validateReadonlyCliCommand('rm', ['-rf', '.'], ws, ws), /\[READONLY_CLI_DENIED\]/);
    assert.throws(() => validateReadonlyCliCommand('/bin/ls', [], ws, ws), /\[READONLY_CLI_DENIED\]/);
    assert.throws(() => validateReadonlyCliCommand('find', ['.', '-exec', 'echo', '{}', ';'], ws, ws), /\[READONLY_CLI_DENIED\]/);
    assert.throws(() => validateReadonlyCliCommand('find', ['.', '-delete'], ws, ws), /\[READONLY_CLI_DENIED\]/);
    assert.throws(() => validateReadonlyCliCommand('find', ['.', '-execdir', 'sh', ';'], ws, ws), /\[READONLY_CLI_DENIED\]/);
    assert.throws(() => validateReadonlyCliCommand('find', ['.', '-fprint', 'out.txt'], ws, ws), /\[READONLY_CLI_DENIED\]/);
    assert.throws(() => validateReadonlyCliCommand('rg', ['--pre=cat', 'foo'], ws, ws), /\[READONLY_CLI_DENIED\]/);
    assert.throws(() => validateReadonlyCliCommand('ls', [], path.dirname(ws), ws), /\[READONLY_CLI_DENIED\]/);
  });

  it('enforces workspaceRoot path confinement and symlink safety on PURE_READONLY_BINARIES', async () => {
    const ws = createTempWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-readonly-outside-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(ws, 'escape-file-link'));
    fs.symlinkSync(outsideDir, path.join(ws, 'escape-dir-link'));

    const deniedCases: Array<[string, string[]]> = [
      ['cat', ['/etc/passwd']],
      ['cat', ['../../etc/passwd']],
      ['cat', ['-n', '/etc/passwd']],
      ['cat', ['--', '/etc/passwd']],
      ['head', ['-n', '5', '/etc/hosts']],
      ['tail', ['-n', '5', '/etc/hosts']],
      ['ls', ['/tmp']],
      ['stat', ['-f', '%z', '/etc/hosts']],
      ['wc', ['--files0-from=README.md']],
      ['find', ['/etc', '-maxdepth', '1']],
      ['find', ['-L', '/etc', '-maxdepth', '1']],
      ['rg', ['root', '/etc/passwd']],
      ['rg', ['-e', 'root', '/etc/passwd']],
      ['grep', ['-f', '/etc/hosts', 'src']],
      ['rg', ['--ignore-file', '/etc/hosts', 'line1', '.']],
      ['rg', ['foo', '~/.ssh']],
      ['cat', ['escape-file-link']],
      ['cat', ['escape-dir-link/secret.txt']],
      ['cat', ['escape-dir-link/nonexistent.txt']],
      ['rg', ['TOP_SECRET', 'escape-file-link']],
      // P1 #2: BSD/macOS find pre-flags & -L/-f/-follow symlink escapes
      ['find', ['-f', '/outside/a.txt']],
      ['find', ['-f/outside/a.txt']],
      ['find', ['-Ef', '/outside/a.txt']],
      ['find', ['-Ef/outside/a.txt']],
      ['find', ['-E', '/outside', '-maxdepth', '1']],
      ['find', ['-s', '/outside', '-maxdepth', '1']],
      ['find', ['-x', '/outside', '-maxdepth', '1']],
      ['find', ['-Ex', '/outside', '-maxdepth', '1']],
      ['find', ['-L', '.', '-maxdepth', '2']],
      ['find', ['-EL', '.', '-maxdepth', '2']],
      ['find', ['-sL', '.', '-maxdepth', '2']],
      ['find', ['.', '-follow', '-maxdepth', '2']],
      ['find', ['-O3', '/outside']],
      ['find', ['-D', 'tree', '/outside']],
      // P1 #3: rg / grep workspace isolation bypasses
      ['rg', ['--files', '/outside']],
      ['rg', ['--in=targets.txt', 'TOP_SECRET']],
      ['rg', ['--in', 'targets.txt', 'TOP_SECRET']],
      ['rg', ['--in0=targets.txt', 'TOP_SECRET']],
      ['rg', ['--in0', 'targets.txt', 'TOP_SECRET']],
      ['rg', ['--pre-glob=*.txt', 'foo']],
      ['rg', ['-if/outside/a.txt', '.']],
      ['rg', ['-if', '/outside/a.txt', '.']],
      ['rg', ['-iefoo', '/outside/a.txt']],
      ['grep', ['-if/outside/a.txt', 'README.md']],
      ['grep', ['-if', '/outside/a.txt', 'README.md']],
      ['grep', ['-Rif/outside/a.txt', '.']],
      ['rg', ['--follow', 'foo', '.']],
      ['rg', ['-L', 'foo', '.']],
      ['rg', ['-iL', 'foo', '.']],
      ['grep', ['-R', 'foo', '.']],
      ['grep', ['-iR', 'foo', '.']],
      ['grep', ['-S', 'foo', '.']],
      ['grep', ['-nS', 'foo', '.']],
      ['grep', ['--dereference-recursive', 'foo', '.']],
      ['grep', ['-r', 'line1', '/etc/passwd']],
    ];
    for (const [cmd, args] of deniedCases) {
      assert.throws(
        () => validateReadonlyCliCommand(cmd, args, ws, ws),
        /\[READONLY_CLI_DENIED\]/,
        `Expected ${cmd} ${args.join(' ')} to be denied`,
      );
    }

    // Legitimate in-workspace commands continue to pass
    const okCases: Array<[string, string[]]> = [
      ['cat', ['README.md']],
      ['cat', ['-n', 'README.md']],
      ['head', ['-n', '2', 'README.md']],
      ['ls', ['-la', '.']],
      ['find', ['.', '-maxdepth', '2', '-name', '*.mjs']],
      ['grep', ['line1', 'README.md']],
      ['grep', ['-e', 'line2', 'README.md']],
      ['grep', ['-n', 'line1', 'README.md']],
      ['grep', ['-r', 'not-allowed', 'src']],
      ['grep', ['-rn', 'not-allowed', 'src']],
      ['grep', ['-E', 'line1|line2', 'README.md']],
    ];
    for (const [cmd, args] of okCases) {
      const res = await executeReadonlyCli({ command: cmd, args, cwd: ws, workspaceRoot: ws });
      assert.equal(res.ok, true, `Expected ${cmd} ${args.join(' ')} to succeed: ${res.stderr}`);
    }
    for (const [cmd, args] of [
      ['rg', ['line1', '.']],
      ['rg', ['-e', 'line1', '.']],
      ['rg', ['--files', '.']],
      ['rg', ['-l', 'line1', '.']],
      ['rg', ['-e', '--follow', 'README.md']],
      ['rg', ['-eL', '.']],
      ['find', ['-E', '.', '-maxdepth', '1']],
      ['find', ['-s', '.', '-maxdepth', '1']],
      ['find', ['-x', '.', '-maxdepth', '1']],
      ['find', ['-maxdepth', '1']],
      ['grep', ['-L', 'nonexistent', 'README.md']],
    ] as Array<[string, string[]]>) {
      assert.equal(validateReadonlyCliCommand(cmd, args, ws, ws).command, cmd);
    }
  });

  it('exposes run_readonly_cmd in CodemodeToolsApi, CODEMODE_TOOL_DESCRIPTOR, and MbotRuntimeMcpServer', async () => {
    const ws = createTempWorkspace();
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /run_readonly_cmd/);

    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code' });
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv_1',
      workspaceRoot: ws,
      snapshot: artifact.snapshot,
    });
    const execRes = await executeCodemode({
      code: 'const r = await tools.run_readonly_cmd({ command: "wc", args: ["-l", "README.md"] }); return r;',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(execRes.ok, true);
    assert.equal((execRes.result as { ok: boolean }).ok, true);

    const server = new MbotRuntimeMcpServer({ tools: toolsApi });
    const { url } = await server.start();
    cleanups.push(() => server.close());

    const rpcRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return await tools.run_readonly_cmd({ command: "node", args: ["scripts/check.mjs"] });' },
        },
      }),
    });
    const payload = (await rpcRes.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(payload.result?.isError, false);
    assert.match(payload.result?.content?.[0]?.text ?? '', /script-ok/);
  });

  it('supports allowedRoots/extraDirs confinement, blocks symlink escapes from allowedRoots, and validates command shape', async () => {
    const ws = createTempWorkspace();
    const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-readonly-extra-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-readonly-outside-extra-'));
    cleanups.push(() => fs.rmSync(extraDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));

    fs.mkdirSync(path.join(extraDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(extraDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(extraDir, 'extra.txt'), 'extra-line\n', 'utf8');
    fs.writeFileSync(path.join(extraDir, 'scripts', 'extra-check.mjs'), 'console.log("extra-script-ok");\n', 'utf8');
    fs.writeFileSync(path.join(extraDir, 'src', 'forbidden.mjs'), 'console.log("no");\n', 'utf8');

    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET\n', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(extraDir, 'escape-link'));
    fs.symlinkSync(outsideDir, path.join(extraDir, 'escape-dir'));

    // Valid allowedRoots cwd + path args + node script inside allowedRoot/scripts/
    const extraCat = await executeReadonlyCli({
      command: 'cat',
      args: [path.join(extraDir, 'extra.txt')],
      cwd: ws,
      workspaceRoot: ws,
      allowedRoots: [extraDir],
    });
    assert.equal(extraCat.ok, true);
    assert.equal(extraCat.stdout.trim(), 'extra-line');

    const extraCwdLs = await executeReadonlyCli({
      command: 'ls',
      args: ['-1'],
      cwd: extraDir,
      workspaceRoot: ws,
      allowedRoots: [extraDir],
    });
    assert.equal(extraCwdLs.ok, true);
    assert.match(extraCwdLs.stdout, /extra\.txt/);

    const extraNode = await executeReadonlyCli({
      command: 'node',
      args: ['scripts/extra-check.mjs'],
      cwd: extraDir,
      workspaceRoot: ws,
      allowedRoots: [extraDir],
    });
    assert.equal(extraNode.ok, true);
    assert.equal(extraNode.stdout.trim(), 'extra-script-ok');

    // Denied: outsideDir not in allowedRoots, symlink inside extraDir pointing outside, node outside tools/scripts
    assert.throws(
      () => validateReadonlyCliCommand('cat', [outsideSecret], ws, ws, [extraDir]),
      /\[READONLY_CLI_DENIED\]/,
    );
    assert.throws(
      () => validateReadonlyCliCommand('cat', [path.join(extraDir, 'escape-link')], ws, ws, [extraDir]),
      /\[READONLY_CLI_DENIED\]/,
    );
    assert.throws(
      () => validateReadonlyCliCommand('cat', [path.join(extraDir, 'escape-dir', 'missing.txt')], ws, ws, [extraDir]),
      /\[READONLY_CLI_DENIED\]/,
    );
    assert.throws(
      () => validateReadonlyCliCommand('ls', [], path.join(extraDir, 'escape-dir'), ws, [extraDir]),
      /\[READONLY_CLI_DENIED\]/,
    );
    assert.throws(
      () => validateReadonlyCliCommand('node', ['src/forbidden.mjs'], extraDir, ws, [extraDir]),
      /\[READONLY_CLI_DENIED\]/,
    );
    assert.throws(
      () => validateReadonlyCliCommand('node', [path.join(outsideDir, 'x.mjs')], ws, ws, [extraDir]),
      /\[READONLY_CLI_DENIED\]/,
    );

    // Command shape rejections (whitespace, cmd alias, non-object)
    await assert.rejects(
      () => executeReadonlyCli('git status' as never),
      /\[READONLY_CLI_DENIED\].*object/,
    );
    await assert.rejects(
      () => executeReadonlyCli({ cmd: 'git', workspaceRoot: ws } as never),
      /\[READONLY_CLI_DENIED\].*command must be a non-empty string.*use "command" instead of "cmd"/,
    );
    await assert.rejects(
      () => executeReadonlyCli({ command: 'git status -sb', workspaceRoot: ws }),
      /\[READONLY_CLI_DENIED\].*pass bare binary in "command" and split flags\/paths into "args"/,
    );

    // extraDirs forwarded by createCodemodeToolsApi
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code' });
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv_extra',
      workspaceRoot: ws,
      extraDirs: [extraDir],
      snapshot: artifact.snapshot,
    });
    const res = await toolsApi.run_readonly_cmd!({ command: 'cat', args: ['extra.txt'], cwd: extraDir });
    assert.equal(res.ok, true);
    assert.equal(res.stdout.trim(), 'extra-line');
  });
});
