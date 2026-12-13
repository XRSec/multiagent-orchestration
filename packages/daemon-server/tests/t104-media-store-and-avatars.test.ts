/**
 * Purpose: Unit and HTTP integration tests for Track T104 unified mbot-media:// store, ref-counting, and avatar protocol.
 * Context: Verifies contracts-avatar.ts, MediaBlobStore, MediaLedger, MediaService, /api/media/* routes, and partner/group ref-sync.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t104-media-store-and-avatars.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:assert/strict, and node:sqlite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AVATAR_HUES,
  BUILTIN_AVATAR_ICON_RE,
  MANAGED_MEDIA_URI_RE,
  PartnerManifestSchema,
  isSingleGraphemeEmoji,
  normalizeAvatarValue,
  resolveDefaultAvatarHue,
  validateAvatarValue,
  type HarnessAdapter,
  type HarnessId,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  MAX_MEDIA_IMAGE_BYTES,
  createMbotDaemon,
  type ConversationRecord,
  type DeleteMediaImageResult,
  type ManagedMediaImageRecord,
  type PartnerDetailWithGrantsRecord,
  type RegisteredPartnerRecord,
  type UploadMediaImageResult,
} from '../src/index.ts';
import { BUILTIN_PARTNER_DEFAULT_AVATARS, MediaService } from '../src/media/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'mbot-t104-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createStubAdapter(harness: HarnessId): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `stub_${harness}_${++seq}`;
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

function makeFakePngBuffer(width = 24, height = 16, extra = 0): Buffer {
  const buf = Buffer.alloc(32 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeFakeJpegBuffer(width = 32, height = 24): Buffer {
  // SOI + SOF0 segment (length 11, precision 8, height, width) + EOI
  const buf = Buffer.alloc(17);
  buf[0] = 0xff; buf[1] = 0xd8;
  buf[2] = 0xff; buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[15] = 0xff; buf[16] = 0xd9;
  return buf;
}

function makeFakeWebpVp8lBuffer(width = 40, height = 30): Buffer {
  const buf = Buffer.alloc(28);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(20, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(8, 16);
  buf[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(packed >>> 0, 21);
  return buf;
}

async function apiJson<T>(baseUrl: string, method: string, routePath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as {
    ok: boolean;
    data?: T;
    error?: { code: string; message: string; refCount?: number };
  };
  return { status: res.status, json, headers: res.headers };
}

async function startTestDaemon() {
  const root = makeTempDir();
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const daemon = createMbotDaemon({
    dbPath: path.join(stateDir, 'daemon.db'),
    partnersRootDir,
    workspaceRoot: root,
    stateDir,
    seedOptionalBundled: false,
    brokerMode: 'in-process',
    autoStartScheduler: false,
    adapters: {
      agy: createStubAdapter('agy'),
      'claude-code': createStubAdapter('claude-code'),
    },
  });
  cleanups.push(async () => { await daemon.stop({ killSessions: true }); });
  const addr = await daemon.start();
  return { root, partnersRootDir, stateDir, daemon, baseUrl: addr.baseUrl };
}

describe('Track T104: Four-Tier Avatar Protocol & Hue Helpers', () => {
  it('validates managed URIs, builtin icons, single-grapheme emojis, and rejects unsafe values', () => {
    assert.deepEqual(AVATAR_HUES, ['red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink', 'graphite']);

    const validHash = 'a'.repeat(64);
    const validMedia = `mbot-media://blobs/${validHash}.png`;
    assert.equal(MANAGED_MEDIA_URI_RE.test(validMedia), true);
    assert.equal(validateAvatarValue(`  ${validMedia}  `).valid, true);
    assert.equal(normalizeAvatarValue(`  ${validMedia}  `), validMedia);

    const validIcon = 'mbot://avatar/icon/lead-code';
    assert.equal(BUILTIN_AVATAR_ICON_RE.test(validIcon), true);
    assert.deepEqual(validateAvatarValue(validIcon), { valid: true, kind: 'icon', value: validIcon });

    for (const emoji of ['🚀', '👨‍👩‍👧‍👦', '❤️', '🇺🇸', '1️⃣', '🤖']) {
      assert.equal(isSingleGraphemeEmoji(emoji), true, `Expected valid single emoji: ${emoji}`);
      assert.deepEqual(validateAvatarValue(emoji), { valid: true, kind: 'emoji', value: emoji });
    }

    assert.deepEqual(validateAvatarValue('   '), { valid: true, kind: 'empty', value: null });
    assert.deepEqual(validateAvatarValue(null), { valid: true, kind: 'empty', value: null });

    for (const bad of [
      'https://example.com/avatar.png',
      'http://localhost/avatar.png',
      'data:image/png;base64,AAAA',
      '/tmp/local-avatar.png',
      '<svg><script>alert(1)</script></svg>',
      'A',
      '1',
      '🚀🔥',
      'mbot://avatar/icon/UPPERCASE',
      'mbot://avatar/icon/../etc',
      `mbot-media://blobs/${validHash}.svg`,
      `mbot-media://blobs/${'z'.repeat(64)}.png`,
    ]) {
      assert.equal(validateAvatarValue(bad).valid, false, `Expected rejection for: ${bad}`);
      assert.equal(normalizeAvatarValue(bad), null);
    }

    const hueA = resolveDefaultAvatarHue('lead-orchestrator');
    const hueB = resolveDefaultAvatarHue('lead-orchestrator');
    assert.equal(hueA, hueB);
    assert.equal(AVATAR_HUES.includes(hueA), true);
  });
});

describe('Track T104: Media Blob Store, Magic-Byte Validation & HTTP Routes', () => {
  it('deduplicates identical uploads, sniffs PNG/JPEG/WebP magic bytes, rejects SVG/oversized, and blocks path traversal', async () => {
    const { stateDir, baseUrl } = await startTestDaemon();

    // 1. Upload PNG
    const pngBytes = makeFakePngBuffer(24, 16, 1);
    const up1 = await apiJson<UploadMediaImageResult>(baseUrl, 'POST', '/api/media/images', {
      dataBase64: pngBytes.toString('base64'),
      label: 'Test PNG',
    });
    assert.equal(up1.status, 201);
    assert.equal(up1.json.ok, true);
    assert.equal(up1.json.data?.deduplicated, false);
    const img = up1.json.data!.image;
    assert.equal(img.ext, 'png');
    assert.equal(img.mimeType, 'image/png');
    assert.equal(img.bytes, pngBytes.byteLength);
    assert.equal(img.width, 24);
    assert.equal(img.height, 16);
    assert.equal(img.label, 'Test PNG');
    assert.equal(img.url, `mbot-media://blobs/${img.hash}.png`);
    assert.equal(img.httpPath, `/api/media/blobs/${img.hash}.png`);
    assert.equal(img.refCount, 0);

    // 2. Deduplicated upload (with data URL prefix)
    const up2 = await apiJson<UploadMediaImageResult>(baseUrl, 'POST', '/api/media/images', {
      dataBase64: `data:image/png;base64,${pngBytes.toString('base64')}`,
    });
    assert.equal(up2.status, 201);
    assert.equal(up2.json.data?.deduplicated, true);
    assert.equal(up2.json.data?.image.hash, img.hash);

    const blobsOnDisk = fs.readdirSync(path.join(stateDir, 'media', 'blobs'));
    assert.deepEqual(blobsOnDisk, [`${img.hash}.png`]);

    // 3. Upload JPEG & WebP
    const upJpg = await apiJson<UploadMediaImageResult>(baseUrl, 'POST', '/api/media/images', {
      dataBase64: makeFakeJpegBuffer(32, 24).toString('base64'),
    });
    assert.equal(upJpg.status, 201);
    assert.equal(upJpg.json.data?.image.ext, 'jpg');
    assert.equal(upJpg.json.data?.image.mimeType, 'image/jpeg');
    assert.equal(upJpg.json.data?.image.width, 32);
    assert.equal(upJpg.json.data?.image.height, 24);

    const upWebp = await apiJson<UploadMediaImageResult>(baseUrl, 'POST', '/api/media/images', {
      dataBase64: makeFakeWebpVp8lBuffer(40, 30).toString('base64'),
    });
    assert.equal(upWebp.status, 201);
    assert.equal(upWebp.json.data?.image.ext, 'webp');
    assert.equal(upWebp.json.data?.image.mimeType, 'image/webp');
    assert.equal(upWebp.json.data?.image.width, 40);
    assert.equal(upWebp.json.data?.image.height, 30);

    // 4. Reject SVG (even disguised with data:image/png prefix) & plain text
    const svgRes = await apiJson(baseUrl, 'POST', '/api/media/images', {
      dataBase64: `data:image/png;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')}`,
    });
    assert.equal(svgRes.status, 400);
    assert.equal(svgRes.json.error?.code, 'UNSUPPORTED_MEDIA_TYPE');

    const txtRes = await apiJson(baseUrl, 'POST', '/api/media/images', {
      dataBase64: Buffer.from('hello world').toString('base64'),
    });
    assert.equal(txtRes.status, 400);

    // 5. Reject oversized > 5 MiB
    const oversized = Buffer.alloc(MAX_MEDIA_IMAGE_BYTES + 1, 0xaa);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversized, 0);
    const bigRes = await apiJson(baseUrl, 'POST', '/api/media/images', {
      dataBase64: oversized.toString('base64'),
    });
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.json.error?.code, 'MEDIA_TOO_LARGE');

    // 6. Serve raw blob with strict headers
    const blobRes = await fetch(`${baseUrl}${img.httpPath}`);
    assert.equal(blobRes.status, 200);
    assert.equal(blobRes.headers.get('content-type'), 'image/png');
    assert.equal(blobRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(blobRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const servedBuf = Buffer.from(await blobRes.arrayBuffer());
    assert.deepEqual(servedBuf, pngBytes);

    // 7. Reject path traversal & malformed filenames
    const travRes = await apiJson(baseUrl, 'GET', '/api/media/blobs/..%2F..%2Fetc%2Fpasswd');
    assert.equal(travRes.status, 400);
    assert.equal(travRes.json.error?.code, 'INVALID_MEDIA_FILENAME');

    const badExtRes = await apiJson(baseUrl, 'GET', `/api/media/blobs/${img.hash}.svg`);
    assert.equal(badExtRes.status, 400);
    assert.equal(badExtRes.json.error?.code, 'INVALID_MEDIA_FILENAME');

    // 8. List images
    const listRes = await apiJson<{ images: ManagedMediaImageRecord[] }>(baseUrl, 'GET', '/api/media/images');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.data?.images.length, 3);
  });
});

describe('Track T104: Polymorphic Ref-Counting & Partner/Group Persistence', () => {
  it('shares a single blob between Partner & Group, enforces 409 MEDIA_IN_USE, and cleans up refs on delete', async () => {
    const { root, partnersRootDir, daemon, baseUrl } = await startTestDaemon();

    const png = makeFakePngBuffer(48, 48, 7);
    const upload = await apiJson<UploadMediaImageResult>(baseUrl, 'POST', '/api/media/images', {
      dataBase64: png.toString('base64'),
      label: 'Shared Mascot',
    });
    const media = upload.json.data!.image;

    // Create Partner with managed avatar + avatarColor
    const createPartnerRes = await apiJson<PartnerDetailWithGrantsRecord>(baseUrl, 'POST', '/api/partners', {
      id: 'avatar-tester',
      name: 'Avatar Tester',
      description: 'Tests avatar persistence',
      modelTier: 'inherit',
      nativeTools: ['read_file'],
      soulMarkdown: '# Avatar Tester\n',
      avatar: media.url,
      avatarColor: 'teal',
    });
    assert.equal(createPartnerRes.status, 201);
    assert.equal(createPartnerRes.json.data?.manifest.avatar, media.url);
    assert.equal(createPartnerRes.json.data?.manifest.avatarColor, 'teal');

    // Verify manifest.json on disk & SQLite partner list
    const diskManifest = JSON.parse(
      fs.readFileSync(path.join(partnersRootDir, 'avatar-tester', 'manifest.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(diskManifest.avatar, media.url);
    assert.equal(diskManifest.avatarColor, 'teal');

    const partnersList = await apiJson<RegisteredPartnerRecord[]>(baseUrl, 'GET', '/api/partners');
    const foundPartner = partnersList.json.data?.find((p) => p.partnerId === 'avatar-tester');
    assert.equal(foundPartner?.avatar, media.url);
    assert.equal(foundPartner?.avatarColor, 'teal');

    // Create Group Chat and assign the EXACT same managed avatar
    const conv = await daemon.service.createConversation({
      kind: 'group',
      title: 'Avatar Group',
      cwd: root,
      members: [{ partnerId: 'default', role: 'lead' }, { partnerId: 'avatar-tester', role: 'specialist' }],
    });
    const groupPatch = await apiJson<ConversationRecord>(baseUrl, 'PATCH', `/api/conversations/${conv.id}/group-settings`, {
      avatar: media.url,
      avatarColor: 'violet',
    });
    assert.equal(groupPatch.status, 200);
    assert.equal(groupPatch.json.data?.meta?.avatar, media.url);
    assert.equal(groupPatch.json.data?.meta?.avatarColor, 'violet');

    // Ref-count should now be 2 (partner-avatar + group-avatar)
    const listDuringUse = await apiJson<{ images: ManagedMediaImageRecord[] }>(baseUrl, 'GET', '/api/media/images');
    const tracked = listDuringUse.json.data!.images.find((i) => i.hash === media.hash)!;
    assert.equal(tracked.refCount, 2);
    assert.deepEqual(tracked.refs, [
      { refKind: 'partner-avatar', refId: 'avatar-tester' },
      { refKind: 'group-avatar', refId: conv.id },
    ]);

    // Deleting image while referenced must return 409 MEDIA_IN_USE with refCount: 2
    const delConflict = await apiJson(baseUrl, 'DELETE', `/api/media/images/${media.hash}`);
    assert.equal(delConflict.status, 409);
    assert.equal(delConflict.json.error?.code, 'MEDIA_IN_USE');
    assert.equal(delConflict.json.error?.refCount, 2);

    // Updating partner without passing avatar preserves existing avatar
    const updatePartnerNoAvatar = await apiJson<PartnerDetailWithGrantsRecord>(baseUrl, 'PUT', '/api/partners/avatar-tester', {
      name: 'Avatar Tester Renamed',
      description: 'Still has avatar',
      modelTier: 'inherit',
      nativeTools: ['read_file'],
      soulMarkdown: '# Avatar Tester\n',
    });
    assert.equal(updatePartnerNoAvatar.status, 200);
    assert.equal(updatePartnerNoAvatar.json.data?.manifest.avatar, media.url);
    assert.equal(updatePartnerNoAvatar.json.data?.manifest.avatarColor, 'teal');

    // Deleting partner removes ONLY partner-avatar ref; group-avatar remains (refCount === 1)
    const delPartner = await apiJson(baseUrl, 'DELETE', '/api/partners/avatar-tester');
    assert.equal(delPartner.status, 200);

    const listAfterPartnerDel = await apiJson<{ images: ManagedMediaImageRecord[] }>(baseUrl, 'GET', '/api/media/images');
    const afterPartner = listAfterPartnerDel.json.data!.images.find((i) => i.hash === media.hash)!;
    assert.equal(afterPartner.refCount, 1);
    assert.deepEqual(afterPartner.refs, [{ refKind: 'group-avatar', refId: conv.id }]);

    // Still 409 MEDIA_IN_USE with refCount: 1
    const delConflict1 = await apiJson(baseUrl, 'DELETE', `/api/media/images/${media.hash}`);
    assert.equal(delConflict1.status, 409);
    assert.equal(delConflict1.json.error?.refCount, 1);

    // Updating group via updateConversation (meta.avatar -> emoji) also syncs & clears media_ref
    const convMetaUpdate = await daemon.service.updateConversation(conv.id, { meta: { avatar: '🚀' } });
    assert.equal(convMetaUpdate.meta?.avatar, '🚀');
    const listAfterMetaSwap = await apiJson<{ images: ManagedMediaImageRecord[] }>(baseUrl, 'GET', '/api/media/images');
    assert.equal(listAfterMetaSwap.json.data!.images.find((i) => i.hash === media.hash)?.refCount, 0);

    // Assign back to managed media, then permanently delete conversation -> refCount returns to 0
    await daemon.service.updateConversation(conv.id, { meta: { avatar: media.url } });
    assert.equal(daemon.service.media.listMediaImages().find((i) => i.hash === media.hash)?.refCount, 1);
    await daemon.service.deleteConversation(conv.id, { permanent: true });
    assert.equal(daemon.service.media.listMediaImages().find((i) => i.hash === media.hash)?.refCount, 0);

    // Now DELETE /api/media/images/:hash succeeds (200) and removes disk blob
    const delOk = await apiJson<DeleteMediaImageResult>(baseUrl, 'DELETE', `/api/media/images/${media.hash}`);
    assert.equal(delOk.status, 200);
    assert.deepEqual(delOk.json.data, { deleted: true, hash: media.hash });
    assert.equal(daemon.service.media.listMediaImages().length, 0);

    // Test cleanupOrphanBlobs removes unreferenced blobs + stray disk files
    const orphanUp = await apiJson<UploadMediaImageResult>(baseUrl, 'POST', '/api/media/images', {
      dataBase64: makeFakePngBuffer(8, 8, 9).toString('base64'),
    });
    const strayFile = path.join(daemon.service.media.blobStore.blobsDir, `${'b'.repeat(64)}.png`);
    fs.writeFileSync(strayFile, makeFakePngBuffer(4, 4));
    const gc = await (daemon.service.media as MediaService).cleanupOrphanBlobs();
    assert.deepEqual(gc.removedHashes, [orphanUp.json.data!.image.hash]);
    assert.equal(gc.removedFiles, 2);
    assert.equal(fs.existsSync(strayFile), false);
  });

  it('rejects invalid avatar values on partner CRUD, group-settings, and updateConversation', async () => {
    const { root, daemon, baseUrl } = await startTestDaemon();
    const conv = await daemon.service.createConversation({
      kind: 'group',
      title: 'Validation Group',
      cwd: root,
      members: [{ partnerId: 'default', role: 'lead' }],
    });

    const badPartner = await apiJson(baseUrl, 'POST', '/api/partners', {
      id: 'bad-avatar-partner',
      name: 'Bad',
      description: 'Bad avatar',
      modelTier: 'inherit',
      nativeTools: ['read_file'],
      soulMarkdown: '# Bad\n',
      avatar: 'https://evil.example/avatar.png',
    });
    assert.equal(badPartner.status, 400);

    const badGroup = await apiJson(baseUrl, 'PATCH', `/api/conversations/${conv.id}/group-settings`, {
      avatar: '/etc/passwd',
    });
    assert.equal(badGroup.status, 400);

    await assert.rejects(
      () => daemon.service.updateConversation(conv.id, { meta: { avatar: 'not-an-emoji' } }),
      /Avatar must be/,
    );
  });
});

describe('Track T104: Bundled Partner Default Vector Icons & Migrated Fallback', () => {
  it('ships valid built-in icon sentinels in all bundled partner manifests and falls back cleanly for null SQLite rows', async () => {
    const bundledDir = fileURLToPath(new URL('../bundled-partners', import.meta.url));
    const entries = fs.readdirSync(bundledDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    assert.equal(entries.length >= 21, true);

    for (const entry of entries) {
      const manifestRaw = JSON.parse(
        fs.readFileSync(path.join(bundledDir, entry.name, 'manifest.json'), 'utf8'),
      ) as Record<string, unknown>;
      const parsed = PartnerManifestSchema.parse(manifestRaw);
      assert.equal(
        parsed.avatar,
        BUILTIN_PARTNER_DEFAULT_AVATARS[parsed.id],
        `Bundled partner ${parsed.id} must have expected default icon`,
      );
      assert.equal(BUILTIN_AVATAR_ICON_RE.test(parsed.avatar ?? ''), true);
    }

    // Migrated partner row with NULL avatar in SQLite receives built-in fallback without overwriting custom avatars
    const { daemon } = await startTestDaemon();
    daemon.service.store.db
      .prepare(
        `INSERT INTO partners (partner_id, name, description, default_harness, model_tier,
           allowed_tools_json, skills_json, mcp_servers_json, runtime_epoch_sha256, updated_at, config_json, avatar, avatar_color)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'x-intel', 'X 订阅官', 'Migrated', 'agy', 'inherit',
        '[]', '[]', '[]', 'epoch-1', new Date().toISOString(), '{}', null, null,
      );
    const migrated = daemon.service.store.getPartner('x-intel');
    assert.equal(migrated?.avatar, 'mbot://avatar/icon/x');

    daemon.service.store.db
      .prepare('UPDATE partners SET avatar = ? WHERE partner_id = ?')
      .run('🦊', 'x-intel');
    const customized = daemon.service.store.getPartner('x-intel');
    assert.equal(customized?.avatar, '🦊');
  });
});
