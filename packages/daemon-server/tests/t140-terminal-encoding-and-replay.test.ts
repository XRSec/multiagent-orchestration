/**
 * Purpose: Regression tests for Track T140-BE PTY UTF-8 locale initialization and ANSI/CSI/OSC-safe replay buffer rollover.
 * Context: Verifies buildSanitizedTerminalEnv across darwin/linux/win32 and TerminalReplayBuffer rollover across ESC/CSI/OSC and UTF-8.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t140-terminal-encoding-and-replay.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test, node:assert/strict.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TerminalReplayBuffer } from '../src/terminal/output-coalescer.ts';
import { buildSanitizedTerminalEnv } from '../src/terminal/shell-resolver.ts';

describe('Track T140-BE: PTY UTF-8 Locale Initialization', () => {
  it('initializes macOS launchd-like env (no LANG, LC_CTYPE=C, LC_ALL=POSIX) cleanly', () => {
    const env = buildSanitizedTerminalEnv({
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin:/bin',
        LC_CTYPE: 'C',
        LC_ALL: 'POSIX',
      },
    });
    assert.equal(env.LANG, 'en_US.UTF-8');
    assert.equal(env.LC_CTYPE, 'UTF-8');
    assert.equal('LC_ALL' in env, false);
    assert.equal(env.PYTHONIOENCODING, 'utf-8');
    assert.equal(env.TERM, 'xterm-256color');
    assert.equal(env.COLORTERM, 'truecolor');
  });

  it('preserves existing zh_CN.UTF-8 LANG without clobbering and deletes empty LC_ALL', () => {
    const darwinEnv = buildSanitizedTerminalEnv({
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin',
        LANG: 'zh_CN.UTF-8',
        LC_ALL: '',
        PYTHONIOENCODING: 'utf-8',
      },
    });
    assert.equal(darwinEnv.LANG, 'zh_CN.UTF-8');
    assert.equal(darwinEnv.LC_CTYPE, 'UTF-8');
    assert.equal('LC_ALL' in darwinEnv, false);

    const linuxEnv = buildSanitizedTerminalEnv({
      platform: 'linux',
      baseEnv: {
        PATH: '/usr/bin',
        LANG: 'zh_CN.UTF-8',
        LC_CTYPE: 'zh_CN.UTF-8',
      },
    });
    assert.equal(linuxEnv.LANG, 'zh_CN.UTF-8');
    assert.equal(linuxEnv.LC_CTYPE, 'zh_CN.UTF-8');
    assert.equal(linuxEnv.PYTHONIOENCODING, 'utf-8');
  });

  it('normalizes Linux POSIX env (unset LANG, LANG=C, non-UTF-8 LANG/LC_CTYPE)', () => {
    const unsetLang = buildSanitizedTerminalEnv({
      platform: 'linux',
      baseEnv: { PATH: '/usr/bin' },
    });
    assert.equal(unsetLang.LANG, 'en_US.UTF-8');
    assert.equal(unsetLang.PYTHONIOENCODING, 'utf-8');

    const cLang = buildSanitizedTerminalEnv({
      platform: 'linux',
      baseEnv: {
        PATH: '/usr/bin',
        LANG: 'C',
        LC_CTYPE: 'POSIX',
        LC_ALL: 'C',
      },
    });
    assert.equal(cLang.LANG, 'en_US.UTF-8');
    assert.equal(cLang.LC_CTYPE, 'en_US.UTF-8');
    assert.equal('LC_ALL' in cLang, false);

    const isoLang = buildSanitizedTerminalEnv({
      platform: 'linux',
      baseEnv: {
        PATH: '/usr/bin',
        LANG: 'en_US.ISO8859-1',
      },
    });
    assert.equal(isoLang.LANG, 'en_US.UTF-8');
  });

  it('sets PYTHONIOENCODING=utf-8 on Windows without injecting POSIX LANG/LC_CTYPE', () => {
    const winEnv = buildSanitizedTerminalEnv({
      platform: 'win32',
      baseEnv: {
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      },
    });
    assert.equal(winEnv.PYTHONIOENCODING, 'utf-8');
    assert.equal('LANG' in winEnv, false);
    assert.equal('LC_CTYPE' in winEnv, false);
    assert.equal(winEnv.TERM, 'xterm-256color');
    assert.equal(winEnv.COLORTERM, 'truecolor');
  });
});

describe('Track T140-BE: ANSI/CSI/OSC & UTF-8 Safe Replay Buffer Rollover', () => {
  it('never leaves orphaned CSI fragments across every cut point of SGR color sequences', () => {
    const seq = '\x1b[38;2;255;128;0mhello';
    const totalBytes = Buffer.byteLength(seq, 'utf8'); // 22 bytes (17 ESC/CSI + 5 "hello")

    // Test every capacity from 5 bytes ("hello") up to totalBytes - 1.
    for (let cap = 5; cap < totalBytes; cap += 1) {
      const replay = new TerminalReplayBuffer(cap);
      replay.append(seq);
      const out = replay.snapshot().toString('utf8');
      assert.equal(out, 'hello', `Expected exact "hello" at cap=${cap}, got ${JSON.stringify(out)}`);
    }

    // Exact capacity retains the entire sequence intact with zero extra bytes dropped.
    const exact = new TerminalReplayBuffer(totalBytes);
    exact.append(seq);
    assert.equal(exact.snapshot().toString('utf8'), seq);
  });

  it('handles multi-chunk CSI rollover where ESC [ was inside an earlier dropped chunk', () => {
    const replay = new TerminalReplayBuffer(12);
    replay.append('prefix-\x1b[38;2;');
    replay.append('255;128;0mworld');
    assert.equal(replay.snapshot().toString('utf8'), 'world');
  });

  it('never leaves orphaned OSC fragments for BEL and ST (ESC \\) terminators', () => {
    const belSeq = '\x1b]0;my-title\x07prompt';
    for (let cap = 6; cap < Buffer.byteLength(belSeq, 'utf8'); cap += 1) {
      const replay = new TerminalReplayBuffer(cap);
      replay.append(belSeq);
      assert.equal(replay.snapshot().toString('utf8'), 'prompt', `BEL OSC failed at cap=${cap}`);
    }

    const stSeq = '\x1b]7;file://localhost/tmp/dir\x1b\\prompt';
    for (let cap = 6; cap < Buffer.byteLength(stSeq, 'utf8'); cap += 1) {
      const replay = new TerminalReplayBuffer(cap);
      replay.append(stSeq);
      assert.equal(replay.snapshot().toString('utf8'), 'prompt', `ST OSC failed at cap=${cap}`);
    }
  });

  it('drops zero extra bytes when discarded prefix ends outside any escape sequence', () => {
    const text = '0123456789\x1b[31mhi';
    const replay = new TerminalReplayBuffer(7); // Keeps exact "\x1b[31mhi" (7 bytes)
    replay.append(text);
    assert.equal(replay.snapshot().toString('utf8'), '\x1b[31mhi');
  });

  it('bounds lookahead for oversized unterminated OSC sequences', () => {
    const replay = new TerminalReplayBuffer(320);
    replay.append(`\x1b]0;${'x'.repeat(400)}`);
    const snap = replay.snapshot();
    assert.equal(snap.byteLength, 320);
  });

  it('produces strictly valid UTF-8 with zero U+FFFD across CJK and 4-byte emoji rollovers', () => {
    const sample = '你好世界🚀🎉中文测试✅';
    const rawBytes = Buffer.byteLength(sample, 'utf8');

    for (let cap = 4; cap <= rawBytes; cap += 1) {
      const replay = new TerminalReplayBuffer(cap);
      // Feed in uneven chunks to exercise multi-chunk boundary trimming as well.
      for (let i = 0; i < sample.length; i += 2) {
        replay.append(sample.slice(i, i + 2));
      }
      const snap = replay.snapshot();
      const decoded = snap.toString('utf8');
      assert.ok(snap.byteLength <= cap);
      assert.equal(decoded.includes('\uFFFD'), false, `Found U+FFFD at cap=${cap}`);
      assert.equal(Buffer.from(decoded, 'utf8').equals(snap), true, `Invalid UTF-8 roundtrip at cap=${cap}`);
    }

    // Exact t101 invariant preserved
    const cjk = new TerminalReplayBuffer(8);
    cjk.append('你好世界');
    assert.equal(cjk.snapshot().toString('utf8'), '世界');
  });
});
