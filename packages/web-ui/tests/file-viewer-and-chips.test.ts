/**
 * Purpose: Unit tests for T8 inline file chips, bare-filename false-positive guards, and ambiguous candidate disambiguation.
 * Context: Verifies fileViewerModel helpers, workspaceFilesClient ambiguous type guard, and fileViewerStore state transitions.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/file-viewer-and-chips.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/api/workspaceFilesClient.ts, ../src/features/file-viewer/{fileViewerModel,fileViewerStore}.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAmbiguousWorkspaceFileRead,
  type WorkspaceFileAmbiguousResult,
  type WorkspaceFileReadResult,
} from '../src/api/workspaceFilesClient.ts';
import {
  formatFileChipLabel,
  isInlineFileChipCandidate,
  parseFileReference,
  splitCandidatePath,
} from '../src/features/file-viewer/fileViewerModel.ts';
import {
  getFileViewerState,
  openFileViewer,
  resetFileViewerState,
} from '../src/features/file-viewer/fileViewerStore.ts';

test('formatFileChipLabel strips directory prefixes and preserves optional line numbers', () => {
  assert.equal(formatFileChipLabel({ filePath: 'packages/web-ui/src/App.tsx' }), 'App.tsx');
  assert.equal(
    formatFileChipLabel({ filePath: '.mbot/dev-blackboard/tracks/T8-smart-file-chips-and-lazy-resolver.md' }),
    'T8-smart-file-chips-and-lazy-resolver.md',
  );
  assert.equal(formatFileChipLabel({ filePath: 'src/features/chat/MarkdownContent.tsx', line: 42 }), 'MarkdownContent.tsx:42');
  assert.equal(formatFileChipLabel({ filePath: 'AGENTS.md' }), 'AGENTS.md');
  assert.equal(formatFileChipLabel({ filePath: 'C:\\repo\\src\\index.ts', line: 9 }), 'index.ts:9');
  assert.equal(formatFileChipLabel({ filePath: 'packages/web-ui/src/App.tsx/' }), 'App.tsx');
});

test('isInlineFileChipCandidate accepts path-prefixed refs, line-suffixed refs, and safe bare filenames', () => {
  const positives = [
    'packages/web-ui/src/App.tsx',
    '~/notes/todo.md',
    './local.ts',
    '../shared/schema.json',
    'src\\windows\\file.ts',
    'AGENTS.md',
    'SubagentColumnPane.tsx',
    'package.json',
    'workspace-files-routes.ts',
    'MarkdownContent.tsx:42',
    'Dockerfile',
    'Makefile',
    'Justfile',
    'schema.prisma',
    'styles.scss',
  ];
  for (const raw of positives) {
    const ref = parseFileReference(raw);
    assert.ok(ref, `expected parseFileReference(${raw}) to be non-null`);
    assert.equal(isInlineFileChipCandidate(raw, ref), true, `expected ${raw} to be accepted as file chip`);
  }
});

test('isInlineFileChipCandidate blocks framework names, domain TLDs, version strings, and URLs', () => {
  const negatives = [
    'Node.js',
    'Next.js',
    'Vue.js',
    'React.js',
    'gate.io',
    'socket.io',
    'example.com',
    'bun.sh',
    'deno.land',
    'my.app',
    'tool.dev',
    'v6.4.6',
    '1.2.3',
    'v2.0.0-beta.1',
    'https://example.com/a.ts',
    'http://localhost:3000/index.ts',
    'mailto:user@example.com',
    '/tmp',
    '/etc',
    '/var',
    '/btw',
    '/health',
  ];
  for (const raw of negatives) {
    const ref = parseFileReference(raw);
    assert.equal(isInlineFileChipCandidate(raw, ref), false, `expected ${raw} to be rejected`);
  }
  assert.equal(isInlineFileChipCandidate('missing', null), false);
});

test('isAmbiguousWorkspaceFileRead, splitCandidatePath, and candidate selection preserve viewer context', () => {
  const ambiguousData: WorkspaceFileAmbiguousResult = {
    ambiguous: true,
    requestedPath: 'index.ts',
    candidates: [
      {
        path: '/repo/packages/web-ui/src/index.ts',
        relativePath: 'packages/web-ui/src/index.ts',
        name: 'index.ts',
        ext: 'ts',
        sizeBytes: 512,
        mtimeMs: 1000,
      },
      {
        path: '/repo/packages/daemon-server/src/index.ts',
        relativePath: 'packages/daemon-server/src/index.ts',
        name: 'index.ts',
        ext: 'ts',
        sizeBytes: 1024,
        mtimeMs: 2000,
      },
    ],
  };
  const resolvedData: WorkspaceFileReadResult = {
    path: '/repo/packages/web-ui/src/index.ts',
    relativePath: 'packages/web-ui/src/index.ts',
    name: 'index.ts',
    ext: 'ts',
    sizeBytes: 512,
    mtimeMs: 1000,
    kind: 'code',
    language: 'typescript',
    mimeType: 'text/plain',
    truncated: false,
    content: 'export {};',
    resolvedFrom: 'index.ts',
    matchedBy: 'basename',
  };

  assert.equal(isAmbiguousWorkspaceFileRead(ambiguousData), true);
  assert.equal(isAmbiguousWorkspaceFileRead(resolvedData), false);

  assert.deepEqual(splitCandidatePath('packages/web-ui/src/index.ts'), {
    name: 'index.ts',
    dir: 'packages/web-ui/src',
  });
  assert.deepEqual(splitCandidatePath('AGENTS.md'), { name: 'AGENTS.md', dir: '' });
  assert.deepEqual(splitCandidatePath('/AGENTS.md'), { name: 'AGENTS.md', dir: '/' });

  resetFileViewerState();
  openFileViewer({ filePath: 'index.ts', cwd: '/repo', initialLine: 18, conversationId: 'conv-t8' });
  const chosen = ambiguousData.candidates[1];
  const prevState = getFileViewerState();
  openFileViewer({
    filePath: chosen.path,
    cwd: prevState.cwd ?? undefined,
    initialLine: prevState.initialLine ?? undefined,
    conversationId: prevState.conversationId ?? undefined,
  });

  const nextState = getFileViewerState();
  assert.equal(nextState.open, true);
  assert.equal(nextState.filePath, '/repo/packages/daemon-server/src/index.ts');
  assert.equal(nextState.cwd, '/repo');
  assert.equal(nextState.initialLine, 18);
  assert.equal(nextState.conversationId, 'conv-t8');
  assert.equal(nextState.refreshNonce, prevState.refreshNonce + 1);
  resetFileViewerState();
});
