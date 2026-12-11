/**
 * Purpose: Deterministic Node >= 22.18 tests for T92 frontend conversationId propagation, extraDirs edit watching, and fileViewer.css cleanup.
 * Context: Verifies workspaceFilesClient.ts query serialization, fileViewerStore.ts extraDirs matching, wiring, and CSS/line budgets.
 * Exports/Usage: Executed via `node --test tests/t92-file-viewer-extra-dirs-ui.test.ts` inside packages/web-ui.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, ../src/api/workspaceFilesClient.ts, ../src/features/file-viewer/fileViewerStore.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildWorkspaceFileRawUrl,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from '../src/api/workspaceFilesClient.ts';
import {
  getFileViewerState,
  markFileChangedIfOpen,
  openFileViewer,
  resetFileViewerState,
} from '../src/features/file-viewer/fileViewerStore.ts';

const SRC_ROOT = path.resolve(import.meta.dirname, '..', 'src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, relPath), 'utf8');
}

afterEach(() => {
  resetFileViewerState();
});

describe('T92 Frontend conversationId propagation & fileViewer.css hygiene', () => {
  it('buildWorkspaceFileRawUrl appends conversationId when non-empty and omits when absent/blank', () => {
    const withConv = buildWorkspaceFileRawUrl('http://127.0.0.1:4312', 'badge.png', '/tmp/group-cwd', 3, 'conv-92');
    const urlWithConv = new URL(withConv);
    assert.equal(urlWithConv.pathname, '/api/files/raw');
    assert.equal(urlWithConv.searchParams.get('path'), 'badge.png');
    assert.equal(urlWithConv.searchParams.get('cwd'), '/tmp/group-cwd');
    assert.equal(urlWithConv.searchParams.get('v'), '3');
    assert.equal(urlWithConv.searchParams.get('conversationId'), 'conv-92');

    const withoutConv = buildWorkspaceFileRawUrl('http://127.0.0.1:4312', 'badge.png', '/tmp/group-cwd', 3, '   ');
    const urlWithoutConv = new URL(withoutConv);
    assert.equal(urlWithoutConv.searchParams.has('conversationId'), false);
  });

  it('readWorkspaceFile and searchWorkspaceFiles serialize conversationId cleanly when provided and omit when absent', async () => {
    const capturedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      capturedUrls.push(url);
      if (url.includes('/api/files/search')) {
        return new Response(JSON.stringify({ ok: true, data: { cwd: '/tmp/group', files: [] } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            path: '/repo/agy-adapter.ts',
            relativePath: 'agy-adapter.ts',
            name: 'agy-adapter.ts',
            ext: '.ts',
            sizeBytes: 10,
            mtimeMs: 1,
            kind: 'code',
            language: 'typescript',
            mimeType: 'text/plain',
            truncated: false,
            content: 'export {};',
          },
        }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch;

    try {
      await readWorkspaceFile('http://127.0.0.1:4312', 'agy-adapter.ts', '/tmp/group', undefined, 'conv-92');
      await readWorkspaceFile('http://127.0.0.1:4312', 'agy-adapter.ts', '/tmp/group', { conversationId: 'conv-opt' });
      await readWorkspaceFile('http://127.0.0.1:4312', 'agy-adapter.ts', '/tmp/group');
      await searchWorkspaceFiles('http://127.0.0.1:4312', { cwd: '/tmp/group', conversationId: 'conv-92', q: 'agy', limit: 20 });
      await searchWorkspaceFiles('http://127.0.0.1:4312', { cwd: '/tmp/group', q: 'agy', limit: 20 });
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(new URL(capturedUrls[0]).searchParams.get('conversationId'), 'conv-92');
    assert.equal(new URL(capturedUrls[1]).searchParams.get('conversationId'), 'conv-opt');
    assert.equal(new URL(capturedUrls[2]).searchParams.has('conversationId'), false);
    assert.equal(new URL(capturedUrls[3]).searchParams.get('conversationId'), 'conv-92');
    assert.equal(new URL(capturedUrls[3]).searchParams.get('q'), 'agy');
    assert.equal(new URL(capturedUrls[4]).searchParams.has('conversationId'), false);
  });

  it('markFileChangedIfOpen matches edits against resolved extraDirs fileResult.path when bare filename was opened', () => {
    openFileViewer({
      filePath: 'agy-adapter.ts',
      cwd: '/tmp/group-cwd',
      conversationId: 'conv-92',
    });

    // Unrelated file edit inside extraDir must NOT trigger change notice
    markFileChangedIfOpen(['packages/agent-bridge/src/harness/other.ts'], '/tmp/group-cwd', {
      resolvedPath: '/repo/packages/agent-bridge/src/harness/agy-adapter.ts',
      extraDirs: ['/repo'],
    });
    assert.equal(getFileViewerState().fileChangedNotice, false);

    // ExtraDir-relative edit matching resolvedPath MUST trigger change notice
    markFileChangedIfOpen(['packages/agent-bridge/src/harness/agy-adapter.ts'], '/tmp/group-cwd', {
      resolvedPath: '/repo/packages/agent-bridge/src/harness/agy-adapter.ts',
      extraDirs: ['/repo'],
    });
    assert.equal(getFileViewerState().fileChangedNotice, true);

    // Reset and verify absolute edit also matches resolvedPath
    openFileViewer({ filePath: 'agy-adapter.ts', cwd: '/tmp/group-cwd', conversationId: 'conv-92' });
    markFileChangedIfOpen(['/repo/packages/agent-bridge/src/harness/agy-adapter.ts'], '/tmp/group-cwd', {
      resolvedPath: '/repo/packages/agent-bridge/src/harness/agy-adapter.ts',
      extraDirs: ['/repo'],
    });
    assert.equal(getFileViewerState().fileChangedNotice, true);
  });

  it('GlobalFileViewerHost, FileViewerRenderers, and RightSidebarFilesTab wire effective conversationId', () => {
    const hostSrc = readSrc('features/file-viewer/GlobalFileViewerHost.tsx');
    const renderersSrc = readSrc('features/file-viewer/FileViewerRenderers.tsx');
    const sidebarFilesSrc = readSrc('features/workspace-hub/RightSidebarFilesTab.tsx');

    assert.match(hostSrc, /effectiveConversationId\s*=\s*viewerState\.conversationId\s*\?\?\s*activeConversationId/);
    assert.match(hostSrc, /readWorkspaceFile\([^)]*conversationId\s*\?\?\s*undefined/);
    assert.match(hostSrc, /<FileViewerBody[\s\S]*?conversationId=\{conversationId\}/);
    assert.match(hostSrc, /useAgentFileEditWatcher\(viewerState\.open,\s*fileResult\?\.path\s*\?\?\s*null\)/);
    assert.match(hostSrc, /extraDirs:\s*readConvExtraDirs\(/);

    assert.match(renderersSrc, /conversationId\?:\s*string\s*\|\s*null;/);
    assert.match(renderersSrc, /buildWorkspaceFileRawUrl\([\s\S]*?conversationId\s*\?\?\s*undefined/);

    assert.match(sidebarFilesSrc, /searchWorkspaceFiles\([\s\S]*?conversationId/);
    assert.match(sidebarFilesSrc, /useWorkspaceFileSearch\(\{\s*enabled:\s*active,\s*baseUrl,\s*cwd,\s*conversationId,\s*query\s*\}\)/);
  });

  it('fileViewer.css removes backdrop-filter blur and all owned files obey <= 500L and D7 clean paths', () => {
    const css = readSrc('features/file-viewer/fileViewer.css');
    assert.equal(/backdrop-filter\s*:/i.test(css), false, 'fileViewer.css must not use backdrop-filter');
    assert.match(css, /background-color:\s*var\(--overlay-modal\)/);
    assert.match(css, /background-color:\s*var\(--bg-elevated\)/);
    assert.match(css, /border:\s*1px\s+solid\s+var\(--border-strong\)/);

    const ownedFiles = [
      'api/workspaceFilesClient.ts',
      'features/file-viewer/fileViewerStore.ts',
      'features/file-viewer/GlobalFileViewerHost.tsx',
      'features/file-viewer/FileViewerRenderers.tsx',
      'features/file-viewer/fileViewer.css',
      'features/workspace-hub/RightSidebarFilesTab.tsx',
    ];
    for (const rel of ownedFiles) {
      const content = readSrc(rel);
      const lineCount = content.split('\n').length;
      assert.ok(lineCount <= 500, `${rel} exceeds 500 lines (${lineCount})`);
      assert.equal(/\/Users\//.test(content), false, `${rel} contains forbidden /Users/ path`);
    }
  });
});
