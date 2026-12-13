/**
 * Purpose: Comprehensive tests for Track T146 .skill ZIP archive codec, security guards, progressive shard discovery, and HTTP import/export.
 * Context: Verifies zero-dependency ZIP round-trip, zip-slip/symlink/size-bomb rejection, 0-body-token manifests, and REST endpoints.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t146-skill-archive-and-progressive-sharding.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:zlib), @multiagent/agent-bridge, and ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { compileByteZeroSystemPrompt, formatCompactAvailableSkillsXml } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { listBotPoolSkills } from '../src/capabilities/index.ts';
import { projectCompactSkillManifestEntries } from '../src/capabilities/capability-facade-helper.ts';
import {
  decodeSkillArchiveZip,
  discoverSkillProgressiveShards,
  encodeSkillArchiveZip,
  exportSkillDirectoryToArchive,
  extractSkillArchiveEntries,
  SkillArchiveError,
} from '../src/capabilities/skill-archive-codec.ts';
import { createMbotDaemon } from '../src/index.ts';
import { PartnerRegistryManager } from '../src/orchestrator/partner-registry.ts';
import { DaemonImportStore } from '../src/db/import-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function mkTempDir(prefix = 'mbot-t146-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createStubAdapter(harness: HarnessId): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `t146_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) { return { turnId: turnId ?? 'turn_1' }; },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

function buildRawZipWithRawEntry(
  rawEntryName: string,
  payload: Buffer,
  options?: {
    externalAttr?: number;
    method?: number;
    declaredUncompressedSize?: number;
    crcOverride?: number;
  },
): Buffer {
  const nameBytes = Buffer.from(rawEntryName, 'utf8');
  const method = options?.method ?? 0;
  const compressed = method === 8 ? zlib.deflateRawSync(payload) : payload;
  const crc32 = options?.crcOverride ?? (zlib.crc32(payload) >>> 0);
  const uncompressedSize = options?.declaredUncompressedSize ?? payload.byteLength;
  const externalAttr = options?.externalAttr ?? ((0o100644 << 16) >>> 0);

  const lfh = Buffer.allocUnsafe(30 + nameBytes.byteLength);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0x0800, 6);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt16LE(0, 10);
  lfh.writeUInt16LE(0, 12);
  lfh.writeUInt32LE(crc32, 14);
  lfh.writeUInt32LE(compressed.byteLength, 18);
  lfh.writeUInt32LE(uncompressedSize, 22);
  lfh.writeUInt16LE(nameBytes.byteLength, 26);
  lfh.writeUInt16LE(0, 28);
  nameBytes.copy(lfh, 30);

  const cdOffset = lfh.byteLength + compressed.byteLength;
  const cdfh = Buffer.allocUnsafe(46 + nameBytes.byteLength);
  cdfh.writeUInt32LE(0x02014b50, 0);
  cdfh.writeUInt16LE((3 << 8) | 20, 4);
  cdfh.writeUInt16LE(20, 6);
  cdfh.writeUInt16LE(0x0800, 8);
  cdfh.writeUInt16LE(method, 10);
  cdfh.writeUInt16LE(0, 12);
  cdfh.writeUInt16LE(0, 14);
  cdfh.writeUInt32LE(crc32, 16);
  cdfh.writeUInt32LE(compressed.byteLength, 20);
  cdfh.writeUInt32LE(uncompressedSize, 24);
  cdfh.writeUInt16LE(nameBytes.byteLength, 28);
  cdfh.writeUInt16LE(0, 30);
  cdfh.writeUInt16LE(0, 32);
  cdfh.writeUInt16LE(0, 34);
  cdfh.writeUInt16LE(0, 36);
  cdfh.writeUInt32LE(externalAttr, 38);
  cdfh.writeUInt32LE(0, 42);
  nameBytes.copy(cdfh, 46);

  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdfh.byteLength, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([lfh, compressed, cdfh, eocd]);
}

describe('Track T146: .skill ZIP Archive Codec & Progressive Sharding', () => {
  it('round-trips root SKILL.md and nested <skill>/SKILL.md archives (STORED & DEFLATE) with scripts and shards', () => {
    const skillMd = '---\nname: deck-architect\ndescription: Builds slide decks on demand\n---\nRead reference/layout.md before generating.\n';
    const refLayout = '# Layout Shard\nSENTINEL_LAYOUT_BODY_DO_NOT_LEAK\n';
    const shardColors = '# Colors Shard\nSENTINEL_COLORS_BODY_DO_NOT_LEAK\n';
    const scriptBody = '#!/usr/bin/env python3\nprint("ok")\n';

    // 1. Root SKILL.md archive (STORED)
    const rootZip = encodeSkillArchiveZip(
      [
        { path: 'SKILL.md', content: skillMd },
        { path: 'reference/layout.md', content: refLayout },
        { path: 'shards/colors.md', content: shardColors },
        { path: 'scripts/validate.py', content: scriptBody, mode: 0o755 },
      ],
      { compress: false },
    );
    const decodedRoot = decodeSkillArchiveZip(rootZip);
    assert.equal(decodedRoot.detectedRootName, undefined);
    assert.equal(decodedRoot.skillMdContent, skillMd);
    assert.deepEqual(decodedRoot.shards, {
      referenceCount: 2,
      shardPaths: ['reference/layout.md', 'shards/colors.md'],
      hasScripts: true,
    });

    // 2. Nested <skill>/SKILL.md archive (DEFLATE)
    const nestedZip = encodeSkillArchiveZip(
      [
        { path: 'SKILL.md', content: skillMd.repeat(4) },
        { path: 'reference/layout.md', content: refLayout.repeat(4) },
        { path: 'shards/colors.md', content: shardColors.repeat(4) },
        { path: 'scripts/validate.py', content: scriptBody, mode: 0o755 },
      ],
      { rootDirName: 'deck-architect', compress: true },
    );
    const decodedNested = decodeSkillArchiveZip(nestedZip);
    assert.equal(decodedNested.detectedRootName, 'deck-architect');
    assert.deepEqual(decodedNested.shards, {
      referenceCount: 2,
      shardPaths: ['reference/layout.md', 'shards/colors.md'],
      hasScripts: true,
    });

    const extractDir = path.join(mkTempDir('mbot-t146-extract-'), 'deck-architect');
    extractSkillArchiveEntries(nestedZip, extractDir);
    assert.equal(fs.existsSync(path.join(extractDir, 'SKILL.md')), true);
    assert.equal(fs.readFileSync(path.join(extractDir, 'reference', 'layout.md'), 'utf8'), refLayout.repeat(4));
    assert.equal(fs.statSync(path.join(extractDir, 'scripts', 'validate.py')).mode & 0o111, 0o111);

    // 3. Re-export from directory and decode again (ignoring .git / .DS_Store / .mbot-origin.json)
    fs.writeFileSync(path.join(extractDir, '.DS_Store'), 'junk', 'utf8');
    fs.writeFileSync(path.join(extractDir, '.mbot-origin.json'), '{}', 'utf8');
    const reExported = exportSkillDirectoryToArchive(extractDir);
    const reDecoded = decodeSkillArchiveZip(reExported);
    assert.equal(reDecoded.detectedRootName, 'deck-architect');
    assert.equal(reDecoded.entries.some((e) => e.path.includes('.DS_Store') || e.path.includes('.mbot-origin.json')), false);
    assert.deepEqual(reDecoded.shards, decodedNested.shards);
  });

  it('rejects zip-slip traversal, absolute/drive paths, backslashes, null bytes, symlinks, CRC mismatches, missing SKILL.md, and size bombs', () => {
    const validPayload = Buffer.from('---\nname: evil\n---\n', 'utf8');

    const traversalPaths = [
      '../evil.txt',
      'skill/../../evil.txt',
      '/etc/passwd',
      'C:/Windows/win.ini',
      'skill\\..\\evil.txt',
      'SKILL.md\0.txt',
    ];
    for (const badPath of traversalPaths) {
      const badZip = buildRawZipWithRawEntry(badPath, validPayload);
      assert.throws(
        () => decodeSkillArchiveZip(badZip),
        (err: unknown) => err instanceof SkillArchiveError && err.code === 'INVALID_ARCHIVE_PATH',
        `Expected zip-slip rejection for ${badPath}`,
      );
    }

    // Unix symlink entry (S_IFLNK = 0o120000)
    const symlinkZip = buildRawZipWithRawEntry('skill/link.txt', Buffer.from('/etc/passwd', 'utf8'), {
      externalAttr: ((0o120777 << 16) >>> 0),
    });
    assert.throws(
      () => decodeSkillArchiveZip(symlinkZip),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'SYMLINK_REJECTED',
    );

    // Exporting directory containing a physical symlink is rejected
    const symDir = mkTempDir('mbot-t146-sym-');
    fs.writeFileSync(path.join(symDir, 'SKILL.md'), '# Sym\n', 'utf8');
    fs.symlinkSync(path.join(symDir, 'SKILL.md'), path.join(symDir, 'alias.md'));
    assert.throws(
      () => exportSkillDirectoryToArchive(symDir),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'SYMLINK_REJECTED',
    );

    // CRC32 corruption
    const badCrcZip = buildRawZipWithRawEntry('SKILL.md', validPayload, { crcOverride: 0xdeadbeef });
    assert.throws(
      () => decodeSkillArchiveZip(badCrcZip),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'CRC_MISMATCH',
    );

    // Missing SKILL.md / multi-root / depth-2 SKILL.md
    const noSkillZip = encodeSkillArchiveZip([{ path: 'README.md', content: 'hi' }]);
    assert.throws(
      () => decodeSkillArchiveZip(noSkillZip),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'MISSING_SKILL_MD',
    );
    const depth2Zip = encodeSkillArchiveZip([{ path: 'a/b/SKILL.md', content: '# nested' }]);
    assert.throws(
      () => decodeSkillArchiveZip(depth2Zip),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'MISSING_SKILL_MD',
    );

    // Uncompressed size bomb (both honest header and spoofed small header)
    const bombBytes = Buffer.alloc(64 * 1024, 0x41);
    const bombZip = encodeSkillArchiveZip([{ path: 'SKILL.md', content: bombBytes }], { compress: true });
    assert.throws(
      () => decodeSkillArchiveZip(bombZip, { maxUncompressedBytes: 4096 }),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'ARCHIVE_TOO_LARGE',
    );
    const spoofedBombZip = buildRawZipWithRawEntry('SKILL.md', bombBytes, {
      method: 8,
      declaredUncompressedSize: 16,
    });
    assert.throws(
      () => decodeSkillArchiveZip(spoofedBombZip, { maxUncompressedBytes: 4096 }),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'ARCHIVE_TOO_LARGE',
    );

    // Max file count limit
    const manyZip = encodeSkillArchiveZip([
      { path: 'SKILL.md', content: '# Skill' },
      { path: 'reference/a.md', content: 'a' },
      { path: 'reference/b.md', content: 'b' },
    ]);
    assert.throws(
      () => decodeSkillArchiveZip(manyZip, { maxFiles: 2 }),
      (err: unknown) => err instanceof SkillArchiveError && err.code === 'TOO_MANY_FILES',
    );
  });

  it('discovers progressive shard metadata without leaking reference body tokens into system-prompt manifests', async () => {
    const root = mkTempDir('mbot-t146-shards-');
    const stateDir = path.join(root, '.mbot');
    const partnersDir = path.join(root, 'partners');
    const skillDir = path.join(stateDir, 'skills', 'design-pro');
    fs.mkdirSync(path.join(skillDir, 'reference', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'shards'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(
      skillMdPath,
      '---\nname: design-pro\ndescription: Design system router\n---\nCall read_file on reference/tokens.md.\n',
      'utf8',
    );
    const refSentinel = 'SECRET_REFERENCE_SHARD_BODY_TOKEN_9918';
    const shardSentinel = 'SECRET_SHARDS_SUBDIR_TOKEN_4421';
    fs.writeFileSync(path.join(skillDir, 'reference', 'tokens.md'), refSentinel, 'utf8');
    fs.writeFileSync(path.join(skillDir, 'reference', 'nested', 'grid.md'), 'Grid rules', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'shards', 'motion.md'), shardSentinel, 'utf8');
    fs.writeFileSync(path.join(skillDir, 'scripts', 'lint.mjs'), 'console.log("ok");\n', 'utf8');

    const shards = discoverSkillProgressiveShards(skillDir);
    assert.deepEqual(shards, {
      referenceCount: 3,
      shardPaths: ['reference/nested/grid.md', 'reference/tokens.md', 'shards/motion.md'],
      hasScripts: true,
    });

    // Verify compact manifest projection exposes ONLY (id, name, description, skillMdPath)
    const compact = projectCompactSkillManifestEntries([
      {
        id: 'design-pro',
        name: 'design-pro',
        description: 'Design system router',
        skillMdPath,
        ...shards,
      } as { id: string; name: string; description: string; skillMdPath: string },
    ]);
    assert.deepEqual(compact, [
      { id: 'design-pro', name: 'design-pro', description: 'Design system router', skillMdPath },
    ]);
    const serializedCompact = JSON.stringify(compact);
    assert.equal(serializedCompact.includes(refSentinel), false);
    assert.equal(serializedCompact.includes(shardSentinel), false);
    assert.equal(serializedCompact.includes('referenceCount'), false);

    // Verify PartnerRegistryManager + compileByteZeroSystemPrompt emit 0 reference body tokens
    const partnerDir = path.join(partnersDir, 'designer');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), '# Designer\nAlways follow design rules.\n', 'utf8');
    fs.writeFileSync(
      path.join(partnerDir, 'manifest.json'),
      JSON.stringify({
        id: 'designer',
        name: 'Designer',
        description: 'UI Designer',
        defaultHarness: 'agy',
        modelTier: 'flash',
        inheritCustomizations: false,
        nativeTools: ['read_file'],
        skills: ['shared:design-pro'],
        skillGrants: { 'shared:design-pro': { enabled: true, pinned: false } },
        mcpServers: [],
      }),
      'utf8',
    );

    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const reg = new PartnerRegistryManager({
      store,
      importStore: new DaemonImportStore(store),
      partnersRootDir: partnersDir,
      stateDir,
      workspaceRoot: root,
      registerAgentsJson: 'none',
    });
    const compiled = await reg.compilePartner('designer', 'agy', root);
    assert.equal(compiled.snapshot.resolvedSkills.some((s) => s.name === 'design-pro'), true);
    const promptText = await compileByteZeroSystemPrompt({
      soulMarkdown: '# Designer',
      resolvedSkills: compiled.snapshot.resolvedSkills,
      harness: 'agy',
    });
    const xmlManifest = formatCompactAvailableSkillsXml(
      compact.map((c) => ({ name: c.name, trigger: c.description, path: c.skillMdPath })),
    );
    assert.equal(promptText.includes(refSentinel), false);
    assert.equal(promptText.includes(shardSentinel), false);
    assert.equal(xmlManifest.includes(refSentinel), false);
    assert.equal(xmlManifest.includes(shardSentinel), false);
    assert.match(xmlManifest, /design-pro/);
  });

  it('supports HTTP POST /api/capabilities/skills/import-archive (JSON & binary) and GET /export-archive round-trip', async () => {
    const root = mkTempDir('mbot-t146-http-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(partnersRootDir, { recursive: true });

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      seedOptionalBundled: false,
      registerAgentsJson: 'none',
      webUiDistDir: false,
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
      brokerMode: 'in-process',
      adapters: { agy: createStubAdapter('agy'), 'claude-code': createStubAdapter('claude-code') },
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true }));
    const addr = await daemon.start();

    // Create a partner to verify optional partnerId binding
    await fetch(`${addr.baseUrl}/api/partners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'writer',
        name: 'Writer',
        description: 'Writes docs',
        modelTier: 'flash',
        nativeTools: ['read_file'],
        soulMarkdown: '# Writer\n',
        skills: [],
        mcpConfig: { servers: {} },
      }),
    });

    const refBody = '# Formatting Rules\nSHARD_BODY_MARKER_7712\n';
    const archiveBuf = encodeSkillArchiveZip([
      {
        path: 'SKILL.md',
        content: '---\nname: doc-craft\ndescription: Crafts structured docs\n---\nLoad reference/formatting.md when needed.\n',
      },
      { path: 'reference/formatting.md', content: refBody },
      { path: 'shards/checklist.md', content: '# Checklist\nSHARD_CHECKLIST_8812\n' },
      { path: 'scripts/export.py', content: '#!/usr/bin/env python3\n', mode: 0o755 },
    ], { rootDirName: 'doc-craft' });

    // 1. JSON base64 import into global pool
    const jsonImportRes = await fetch(`${addr.baseUrl}/api/capabilities/skills/import-archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        archiveBase64: archiveBuf.toString('base64'),
        filename: 'doc-craft.skill',
      }),
    });
    assert.equal(jsonImportRes.status, 200);
    const jsonImportBody = (await jsonImportRes.json()) as {
      ok: boolean;
      data: { id: string; pool: string; referenceCount: number; shardPaths: string[]; hasScripts: boolean };
    };
    assert.equal(jsonImportBody.ok, true);
    assert.equal(jsonImportBody.data.id, 'doc-craft');
    assert.equal(jsonImportBody.data.pool, 'global');
    assert.equal(jsonImportBody.data.referenceCount, 2);
    assert.deepEqual(jsonImportBody.data.shardPaths, ['reference/formatting.md', 'shards/checklist.md']);
    assert.equal(jsonImportBody.data.hasScripts, true);

    // 2. Duplicate without overwrite returns 409 CONFLICT
    const dupRes = await fetch(`${addr.baseUrl}/api/capabilities/skills/import-archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archiveBase64: archiveBuf.toString('base64') }),
    });
    assert.equal(dupRes.status, 409);

    // 3. Raw binary import into bot pool with overwrite + partnerId binding
    const rootSkillZip = encodeSkillArchiveZip([
      {
        path: 'SKILL.md',
        content: '---\nname: Bot Craft\ndescription: Binary uploaded bot skill\n---\nUse shards.\n',
      },
      { path: 'reference/bot-guide.md', content: '# Bot Guide\n' },
    ]);
    const binImportRes = await fetch(
      `${addr.baseUrl}/api/capabilities/skills/import-archive?filename=bot-craft.skill&pool=bot&partnerId=writer&overwrite=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: new Uint8Array(rootSkillZip),
      },
    );
    assert.equal(binImportRes.status, 200);
    const binData = (await binImportRes.json()) as {
      ok: boolean;
      data: { id: string; pool: string; referenceCount: number; shardPaths: string[]; hasScripts: boolean };
    };
    assert.equal(binData.data.id, 'bot-craft');
    assert.equal(binData.data.pool, 'bot');
    assert.equal(binData.data.referenceCount, 1);
    assert.deepEqual(binData.data.shardPaths, ['reference/bot-guide.md']);
    assert.equal(binData.data.hasScripts, false);
    assert.equal(fs.lstatSync(path.join(partnersRootDir, 'writer', 'skills', 'bot-craft')).isSymbolicLink(), true);
    assert.equal(listBotPoolSkills(stateDir).find((s) => s.id === 'bot-craft')?.referenceCount, 1);

    // 4. Pool & discovery endpoints expose shard metadata without reference body tokens
    const capsRes = await fetch(`${addr.baseUrl}/api/capabilities`);
    const capsJson = (await capsRes.json()) as {
      data: {
        skills: Array<{ id: string; referenceCount: number; shardPaths: string[] }>;
        botSkills: Array<{ id: string; referenceCount: number; shardPaths: string[] }>;
      };
    };
    assert.equal(capsJson.data.skills.find((s) => s.id === 'doc-craft')?.referenceCount, 2);
    assert.equal(capsJson.data.botSkills.find((s) => s.id === 'bot-craft')?.referenceCount, 1);
    assert.equal(JSON.stringify(capsJson).includes('SHARD_BODY_MARKER_7712'), false);

    const discRes = await fetch(`${addr.baseUrl}/api/capabilities/skills`);
    const discText = await discRes.text();
    assert.equal(discText.includes('SHARD_BODY_MARKER_7712'), false);
    const discJson = JSON.parse(discText) as {
      data: { items: Array<{ id: string; referenceCount: number; shardPaths: string[] }> };
    };
    assert.equal(discJson.data.items.find((s) => s.id === 'doc-craft')?.referenceCount, 2);

    // 5. Export archive binary ZIP & JSON format round-trip
    const exportZipRes = await fetch(`${addr.baseUrl}/api/capabilities/skills/doc-craft/export-archive`);
    assert.equal(exportZipRes.status, 200);
    assert.equal(exportZipRes.headers.get('content-type'), 'application/zip');
    assert.equal(exportZipRes.headers.get('content-disposition'), 'attachment; filename="doc-craft.skill"');
    const exportedBuf = Buffer.from(await exportZipRes.arrayBuffer());
    const exportedDecoded = decodeSkillArchiveZip(exportedBuf);
    assert.equal(exportedDecoded.detectedRootName, 'doc-craft');
    assert.deepEqual(exportedDecoded.shards, {
      referenceCount: 2,
      shardPaths: ['reference/formatting.md', 'shards/checklist.md'],
      hasScripts: true,
    });
    assert.equal(exportedDecoded.entries.find((e) => e.path === 'reference/formatting.md')?.content.toString('utf8'), refBody);

    const exportJsonRes = await fetch(`${addr.baseUrl}/api/capabilities/skills/bot-craft/export-archive?pool=bot&format=json`);
    assert.equal(exportJsonRes.status, 200);
    const exportJson = (await exportJsonRes.json()) as {
      ok: boolean;
      data: { id: string; filename: string; archiveBase64: string; referenceCount: number; shardPaths: string[] };
    };
    assert.equal(exportJson.data.id, 'bot-craft');
    assert.equal(exportJson.data.filename, 'bot-craft.skill');
    assert.equal(exportJson.data.referenceCount, 1);
    const reDecodedBot = decodeSkillArchiveZip(Buffer.from(exportJson.data.archiveBase64, 'base64'));
    assert.equal(reDecodedBot.detectedRootName, 'bot-craft');
    assert.deepEqual(reDecodedBot.shards.shardPaths, ['reference/bot-guide.md']);

    // 6. Malicious archive over HTTP returns 400 and missing skill export returns 404
    const evilZip = buildRawZipWithRawEntry('../escape.txt', Buffer.from('pwn', 'utf8'));
    const evilRes = await fetch(`${addr.baseUrl}/api/capabilities/skills/import-archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: new Uint8Array(evilZip),
    });
    assert.equal(evilRes.status, 400);

    const missingExportRes = await fetch(`${addr.baseUrl}/api/capabilities/skills/does-not-exist/export-archive`);
    assert.equal(missingExportRes.status, 404);
  });
});
