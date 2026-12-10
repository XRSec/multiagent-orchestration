/**
 * Purpose: Unit tests for Track T84 Part B friendly trajectory unavailable reason copy and UI wiring.
 * Context: Verifies formatTrajectoryUnavailableReason in trajectoryHelpers.ts / trajectoryModel.ts and call sites in MessageTrajectory.tsx and ProcessSessionRouteView.tsx.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t84-trajectory-reason-copy-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, node:url.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatTrajectoryUnavailableReason as formatFromHelpers } from '../src/features/chat/trajectoryHelpers.ts';
import { formatTrajectoryUnavailableReason } from '../src/features/chat/trajectoryModel.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHAT_DIR = path.resolve(TESTS_DIR, '../src/features/chat');

test('trajectoryModel re-exports formatTrajectoryUnavailableReason from trajectoryHelpers', () => {
  assert.equal(formatTrajectoryUnavailableReason, formatFromHelpers);
  const modelSrc = fs.readFileSync(path.join(CHAT_DIR, 'trajectoryModel.ts'), 'utf8');
  assert.match(
    modelSrc,
    /export\s*\{[\s\S]*\bformatTrajectoryUnavailableReason\b[\s\S]*\}\s*from\s*['"]\.\/trajectoryHelpers\.ts['"]/,
  );
});

test('formatTrajectoryUnavailableReason maps known internal error codes to friendly Chinese copy', () => {
  const rawNotFound = formatTrajectoryUnavailableReason('raw_session_not_found');
  assert.equal(rawNotFound, '未找到该轮对应的原始 CLI 会话轨迹文件（可能已被清理或目录变更）。');
  assert.ok(!rawNotFound.includes('raw_session_not_found'));

  assert.equal(
    formatTrajectoryUnavailableReason('no_trajectory_ref'),
    '该消息未记录原始会话索引，无法加载历史过程。',
  );
  assert.equal(formatTrajectoryUnavailableReason('parse_error'), '解析原始 CLI 会话轨迹失败。');
  assert.equal(formatTrajectoryUnavailableReason('read_failed'), '解析原始 CLI 会话轨迹失败。');
  assert.equal(
    formatTrajectoryUnavailableReason('  raw_session_not_found  '),
    '未找到该轮对应的原始 CLI 会话轨迹文件（可能已被清理或目录变更）。',
  );
});

test('formatTrajectoryUnavailableReason masks unknown ASCII snake_case codes without leaking raw tokens', () => {
  for (const code of ['some_internal_error_code', 'missing_cache_v2', 'unknown']) {
    const out = formatTrajectoryUnavailableReason(code);
    assert.equal(out, '原始 CLI 会话轨迹不可用。');
    assert.ok(!out.includes(code));
  }
});

test('formatTrajectoryUnavailableReason preserves trimmed human-readable custom messages', () => {
  assert.equal(formatTrajectoryUnavailableReason('权限不足，无法读取文件'), '权限不足，无法读取文件');
  assert.equal(formatTrajectoryUnavailableReason('  File moved by user  '), 'File moved by user');
});

test('formatTrajectoryUnavailableReason returns default notice for empty or nullish inputs', () => {
  const fallback = '原始 CLI 会话轨迹已删除或不可用。';
  assert.equal(formatTrajectoryUnavailableReason(undefined), fallback);
  assert.equal(formatTrajectoryUnavailableReason(null), fallback);
  assert.equal(formatTrajectoryUnavailableReason(''), fallback);
  assert.equal(formatTrajectoryUnavailableReason('   '), fallback);
});

test('MessageTrajectory.tsx and ProcessSessionRouteView.tsx wire formatTrajectoryUnavailableReason', () => {
  const messageTrajSrc = fs.readFileSync(path.join(CHAT_DIR, 'MessageTrajectory.tsx'), 'utf8');
  assert.match(messageTrajSrc, /formatTrajectoryUnavailableReason[\s\S]*from\s*['"]\.\/trajectoryModel\.ts['"]/);
  assert.ok(messageTrajSrc.includes('setLazyNotice(formatTrajectoryUnavailableReason(res.reason))'));
  assert.ok(!messageTrajSrc.includes("res.reason || '原始 CLI 会话轨迹已不可用'"));

  const processRouteSrc = fs.readFileSync(path.join(CHAT_DIR, 'ProcessSessionRouteView.tsx'), 'utf8');
  assert.match(processRouteSrc, /formatTrajectoryUnavailableReason[\s\S]*from\s*['"]\.\/trajectoryModel\.ts['"]/);
  assert.ok(processRouteSrc.includes('{formatTrajectoryUnavailableReason(reason)}'));
  assert.ok(!processRouteSrc.includes("reason || '原始 CLI 会话轨迹文件已删除或不可用。'"));
});
