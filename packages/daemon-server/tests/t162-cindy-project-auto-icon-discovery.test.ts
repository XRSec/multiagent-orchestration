/**
 * Purpose: Track T162 (A-113) unit and integration tests for 4-stage project auto-icon discovery, persistent dual-TTL cache, concurrency limits, and /api/projects/auto-icon.
 * Context: Tests project-icon-discovery, project-auto-icon, project-service, and project-routes with zero real internet calls.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t162-cindy-project-auto-icon-discovery.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/projects/*, ../src/http/daemon-http-server.ts, ../src/media/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ConversationRecord, DaemonServiceFacade, WorkbenchSettings } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { MediaService } from '../src/media/index.ts';
import type { RemoteDnsLookupFn } from '../src/media/remote-media-fetcher.ts';
import {
  AUTO_ICON_NEGATIVE_TTL_MS,
  AUTO_ICON_TTL_MS,
  ProjectAutoIconCache,
  ProjectService,
  ProjectStore,
  discoverProjectIcon,
  resolveProjectAutoIconMeta,
  type ProjectAutoIconMeta,
  type ProjectSummary,
} from '../src/projects/index.ts';

const PNG_BASE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const PNG_ALT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const PUBLIC_DNS_LOOKUP: RemoteDnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
const tempDirs: string[] = [];
const daemonStores: DaemonSqliteStore[] = [];
const projectStores: ProjectStore[] = [];
const servers: DaemonHttpServer[] = [];

function makeTempDir(prefix = 'mbot-t162-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function makeSizedPng(base: Buffer, width: number, height: number): Buffer {
  const buf = Buffer.from(base);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function buildMultiPngIco(frames: readonly { width: number; height: number; png: Buffer }[]): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const entries: Buffer[] = [];
  let offset = 6 + frames.length * 16;
  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = frame.width >= 256 ? 0 : frame.width;
    entry[1] = frame.height >= 256 ? 0 : frame.height;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(frame.png.byteLength, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += frame.png.byteLength;
  }
  return Buffer.concat([header, ...entries, ...frames.map((f) => f.png)]);
}

function createTestServices(stateDir: string, defaultCwd: string) {
  const daemonStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
  daemonStores.push(daemonStore);
  const media = new MediaService({ db: daemonStore.db, stateDir });
  const pStore = new ProjectStore({ db: daemonStore.db });
  projectStores.push(pStore);
  const facade = {
    getHealth: () => ({ stateDir }),
    getSettings: () => ({ defaultCwd }) as WorkbenchSettings,
    listConversations: () => [],
    media,
  } as unknown as DaemonServiceFacade;
  return { daemonStore, media, pStore, facade };
}

function makeConv(id: string, cwd: string): ConversationRecord {
  const now = '2026-12-13T00:00:00.000Z';
  return {
    kind: 'dm', title: id, replyMode: 'lead', keepAlive: true, members: [],
    archivedAt: null, trashedAt: null, id, cwd, createdAt: now, updatedAt: now, meta: {},
  } as unknown as ConversationRecord;
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: { ok: boolean; data?: T; error?: { code: string; message: string } } }> {
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  const body = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
  return { status: res.status, body };
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop().catch(() => undefined);
  while (projectStores.length > 0) projectStores.pop()!.close();
  while (daemonStores.length > 0) daemonStores.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T162 Stage 1 & Stage 3 Local Project Auto-Icon Discovery', () => {
  it('discovers app.json, package.json, prioritized tauri.conf.json, manifest.webmanifest, and extracts largest PNG from .ico', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const { media } = createTestServices(stateDir, root);

    // 1. tauri.conf.json prioritizes 128x128@2x.png over icon.png
    const tauriRepo = path.join(root, 'tauri-app');
    fs.mkdirSync(path.join(tauriRepo, 'src-tauri', 'icons'), { recursive: true });
    fs.writeFileSync(path.join(tauriRepo, 'src-tauri', 'tauri.conf.json'), JSON.stringify({
      bundle: { icon: ['icons/icon.png', 'icons/128x128@2x.png'] },
    }));
    fs.writeFileSync(path.join(tauriRepo, 'src-tauri', 'icons', 'icon.png'), PNG_BASE);
    fs.writeFileSync(path.join(tauriRepo, 'src-tauri', 'icons', '128x128@2x.png'), PNG_ALT);
    const tauriHit = await discoverProjectIcon({ rootPath: tauriRepo, allowNetwork: false });
    assert.equal(tauriHit?.kind, 'local');
    assert.equal(tauriHit?.candidate, false);
    assert.equal(tauriHit?.source, 'src-tauri/icons/128x128@2x.png');

    // 2. app.json + manifest.webmanifest + unsafe SVG / symlink escape rejection
    const expoRepo = path.join(root, 'expo-app');
    fs.mkdirSync(path.join(expoRepo, 'public'), { recursive: true });
    const outsidePng = path.join(root, 'outside.png');
    fs.writeFileSync(outsidePng, PNG_BASE);
    fs.symlinkSync(outsidePng, path.join(expoRepo, 'escaped.png'));
    fs.writeFileSync(path.join(expoRepo, 'bad.svg'), '<svg><script>alert(1)</script></svg>');
    fs.writeFileSync(path.join(expoRepo, 'app.json'), JSON.stringify({ expo: { icon: './escaped.png' }, icon: './bad.svg' }));
    fs.writeFileSync(path.join(expoRepo, 'public', 'manifest.webmanifest'), JSON.stringify({
      icons: [{ src: '/app-192.png' }],
    }));
    fs.writeFileSync(path.join(expoRepo, 'public', 'app-192.png'), PNG_BASE);
    const expoHit = await discoverProjectIcon({ rootPath: expoRepo, allowNetwork: false });
    assert.equal(expoHit?.source, 'public/app-192.png');

    // 3. package.json pointing to multi-frame .ico extracts largest embedded PNG and uploads to mbot-media://
    const icoRepo = path.join(root, 'ico-app');
    fs.mkdirSync(icoRepo, { recursive: true });
    const smallPng = makeSizedPng(PNG_BASE, 16, 16);
    const largePng = makeSizedPng(PNG_ALT, 64, 64);
    fs.writeFileSync(path.join(icoRepo, 'package.json'), JSON.stringify({ build: { mac: { icon: 'app.ico' } } }));
    fs.writeFileSync(path.join(icoRepo, 'app.ico'), buildMultiPngIco([
      { width: 16, height: 16, png: smallPng },
      { width: 64, height: 64, png: largePng },
    ]));
    const cache = new ProjectAutoIconCache({ stateDir });
    const meta = await resolveProjectAutoIconMeta({ rootPath: icoRepo, media, cache, allowNetwork: false });
    assert.equal(meta.kind, 'local');
    assert.equal(meta.candidate, false);
    assert.equal(meta.source, 'app.ico');
    assert.match(meta.icon ?? '', /^mbot-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
    const uploadedBlob = await media.readMediaBlob(path.posix.basename(meta.icon!));
    assert.deepEqual(uploadedBlob.bytes, largePng);
  });

  it('discovers unique README.md linked sub-package icon and aborts when duplicate names match', async () => {
    const root = makeTempDir();
    const uniqueRepo = path.join(root, 'cool-widget');
    fs.mkdirSync(path.join(uniqueRepo, 'packages', 'core', 'public'), { recursive: true });
    fs.writeFileSync(path.join(uniqueRepo, 'README.md'), [
      '# Cool Widget',
      '![logo](./ignore-image.png)',
      '[Escape](../outside/README.md)',
      '[Core Package](./packages/core/README.md)',
    ].join('\n'));
    fs.writeFileSync(path.join(uniqueRepo, 'packages', 'core', 'package.json'), JSON.stringify({ name: '@acme/cool-widget' }));
    fs.writeFileSync(path.join(uniqueRepo, 'packages', 'core', 'public', 'icon.png'), PNG_BASE);

    const uniqueHit = await discoverProjectIcon({ rootPath: uniqueRepo, allowNetwork: false });
    assert.equal(uniqueHit?.kind, 'local');
    assert.equal(uniqueHit?.source, 'packages/core/public/icon.png');

    // Duplicate matching sub-packages -> abort cleanly (null)
    fs.mkdirSync(path.join(uniqueRepo, 'packages', 'alt', 'public'), { recursive: true });
    fs.writeFileSync(path.join(uniqueRepo, 'README.md'), '[Core](./packages/core/package.json)\n[Alt](./packages/alt/package.json)\n');
    fs.writeFileSync(path.join(uniqueRepo, 'packages', 'alt', 'package.json'), JSON.stringify({ name: '@other/cool-widget' }));
    fs.writeFileSync(path.join(uniqueRepo, 'packages', 'alt', 'public', 'icon.png'), PNG_ALT);
    const dupHit = await discoverProjectIcon({ rootPath: uniqueRepo, allowNetwork: false });
    assert.equal(dupHit, null);
  });
});

describe('T162 Stage 2 Website & Stage 4 GitHub Discovery (Mocked Network)', () => {
  it('resolves pkg.homepage website icon, GitHub repo homepage icon, and GitHub owner avatar candidate without auto-applying', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const { media } = createTestServices(stateDir, root);
    const icoBytes = buildMultiPngIco([{ width: 32, height: 32, png: makeSizedPng(PNG_ALT, 32, 32) }]);

    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://widget.example.com/') {
        return new Response('<html><head><link rel="icon" href="/favicon.ico"></head></html>', {
          status: 200, headers: { 'content-type': 'text/html' },
        });
      }
      if (url === 'https://widget.example.com/favicon.ico') {
        return new Response(new Uint8Array(icoBytes), { status: 200, headers: { 'content-type': 'image/x-icon' } });
      }
      if (url === 'https://api.github.com/repos/octo/site-repo') {
        return new Response(JSON.stringify({ homepage: 'https://widget.example.com', owner: { avatar_url: 'https://avatars.githubusercontent.com/u/1' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://api.github.com/repos/octo/avatar-repo') {
        return new Response(JSON.stringify({ homepage: '', owner: { avatar_url: 'https://avatars.githubusercontent.com/u/99' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://avatars.githubusercontent.com/u/99') {
        return new Response(new Uint8Array(PNG_BASE), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    // Stage 2: pkg.homepage
    const siteRepo = path.join(root, 'site-proj');
    fs.mkdirSync(siteRepo, { recursive: true });
    fs.writeFileSync(path.join(siteRepo, 'package.json'), JSON.stringify({ homepage: 'https://widget.example.com' }));
    const cache = new ProjectAutoIconCache({ stateDir });
    const siteMeta = await resolveProjectAutoIconMeta({ rootPath: siteRepo, media, cache, fetchFn, lookupFn: PUBLIC_DNS_LOOKUP });
    assert.equal(siteMeta.kind, 'website');
    assert.equal(siteMeta.candidate, false);
    assert.equal(siteMeta.source, 'https://widget.example.com');
    assert.match(siteMeta.icon ?? '', /^mbot-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
    assert.equal(siteMeta.candidateIcon, null);

    // Stage 4a: GitHub meta.homepage -> website icon
    const ghHomeRepo = path.join(root, 'gh-home');
    fs.mkdirSync(path.join(ghHomeRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(ghHomeRepo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:octo/site-repo.git\n');
    const ghHomeMeta = await resolveProjectAutoIconMeta({ rootPath: ghHomeRepo, media, cache, fetchFn, lookupFn: PUBLIC_DNS_LOOKUP });
    assert.equal(ghHomeMeta.kind, 'website');
    assert.equal(ghHomeMeta.candidate, false);
    assert.ok(ghHomeMeta.icon);

    // Stage 4b: GitHub owner.avatar_url -> candidate ONLY (icon MUST remain null!)
    const ghAvatarRepo = path.join(root, 'gh-avatar');
    fs.mkdirSync(ghAvatarRepo, { recursive: true });
    fs.writeFileSync(path.join(ghAvatarRepo, 'package.json'), JSON.stringify({ repository: 'https://github.com/octo/avatar-repo.git' }));
    const ghAvatarMeta = await resolveProjectAutoIconMeta({ rootPath: ghAvatarRepo, media, cache, fetchFn, lookupFn: PUBLIC_DNS_LOOKUP });
    assert.equal(ghAvatarMeta.kind, 'github');
    assert.equal(ghAvatarMeta.candidate, true);
    assert.equal(ghAvatarMeta.source, 'https://github.com/octo');
    assert.equal(ghAvatarMeta.icon, null);
    assert.match(ghAvatarMeta.candidateIcon ?? '', /^mbot-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
  });
});

describe('T162 Persistent Dual-TTL Cache, Dedup, Semaphore & /api/projects/auto-icon Guards', () => {
  it('enforces persistent 24h/1h TTL, mtime invalidation, offline retention, dedup, and max-3 semaphore', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const { media } = createTestServices(stateDir, root);

    // 1. Corrupt cache JSON is ignored cleanly; valid cache persists across instances
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'project-auto-icons.json'), '{not-valid-json');
    const repo = path.join(root, 'cached-repo');
    fs.mkdirSync(repo, { recursive: true });
    const iconFile = path.join(repo, 'icon.png');
    fs.writeFileSync(iconFile, PNG_BASE);

    let nowMs = 10_000_000;
    const cache1 = new ProjectAutoIconCache({ stateDir });
    const m1 = await resolveProjectAutoIconMeta({ rootPath: repo, media, cache: cache1, allowNetwork: false, now: () => nowMs });
    assert.equal(m1.kind, 'local');
    assert.ok(fs.existsSync(path.join(stateDir, 'project-auto-icons.json')));

    // Reload from disk in fresh cache instance -> cache hit within 24h
    const cache2 = new ProjectAutoIconCache({ stateDir });
    const m2 = await resolveProjectAutoIconMeta({ rootPath: repo, media, cache: cache2, allowNetwork: false, now: () => nowMs + 60_000 });
    assert.equal(m2.icon, m1.icon);

    // Local mtime invalidation
    fs.writeFileSync(iconFile, PNG_ALT);
    const future = new Date(Date.now() + 20_000);
    fs.utimesSync(iconFile, future, future);
    const m3 = await resolveProjectAutoIconMeta({ rootPath: repo, media, cache: cache2, allowNetwork: false, now: () => nowMs + 60_000 });
    assert.notEqual(m3.icon, m1.icon);

    // Negative cache 1h TTL
    const emptyRepo = path.join(root, 'empty-repo');
    fs.mkdirSync(emptyRepo, { recursive: true });
    const neg1 = await resolveProjectAutoIconMeta({ rootPath: emptyRepo, media, cache: cache2, allowNetwork: false, now: () => nowMs });
    assert.equal(neg1.kind, 'none');
    fs.writeFileSync(path.join(emptyRepo, 'icon.png'), PNG_BASE);
    const negCached = await resolveProjectAutoIconMeta({ rootPath: emptyRepo, media, cache: cache2, allowNetwork: false, now: () => nowMs + AUTO_ICON_NEGATIVE_TTL_MS - 1 });
    assert.equal(negCached.kind, 'none');
    const negExpired = await resolveProjectAutoIconMeta({ rootPath: emptyRepo, media, cache: cache2, allowNetwork: false, now: () => nowMs + AUTO_ICON_NEGATIVE_TTL_MS + 1 });
    assert.equal(negExpired.kind, 'local');

    // Offline retention on transient failure after 24h TTL expiry
    let networkOnline = true;
    const netRepo = path.join(root, 'net-repo');
    fs.mkdirSync(netRepo, { recursive: true });
    fs.writeFileSync(path.join(netRepo, 'package.json'), JSON.stringify({ homepage: 'https://offline-test.example.com' }));
    let fetchCount = 0;
    const flakyFetch: typeof fetch = async (input) => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (!networkOnline) throw new Error('ENETUNREACH');
      const u = String(input);
      if (u === 'https://offline-test.example.com/') return new Response('<link rel="icon" href="/icon.png">', { status: 200 });
      return new Response(new Uint8Array(PNG_BASE), { status: 200 });
    };
    const net1 = await resolveProjectAutoIconMeta({ rootPath: netRepo, media, cache: cache2, fetchFn: flakyFetch, lookupFn: PUBLIC_DNS_LOOKUP, now: () => nowMs });
    assert.equal(net1.kind, 'website');
    networkOnline = false;
    const retained = await resolveProjectAutoIconMeta({
      rootPath: netRepo, media, cache: cache2, fetchFn: flakyFetch, lookupFn: PUBLIC_DNS_LOOKUP, now: () => nowMs + AUTO_ICON_TTL_MS + 100,
    });
    assert.equal(retained.icon, net1.icon);
    assert.equal(retained.checkedAt, nowMs + AUTO_ICON_TTL_MS + 100);

    // In-flight deduplication (5 concurrent calls -> 1 fetch sequence)
    networkOnline = true;
    fetchCount = 0;
    const dedupRepo = path.join(root, 'dedup-repo');
    fs.mkdirSync(dedupRepo, { recursive: true });
    fs.writeFileSync(path.join(dedupRepo, 'package.json'), JSON.stringify({ homepage: 'https://offline-test.example.com' }));
    const dedupResults = await Promise.all(Array.from({ length: 5 }, () =>
      resolveProjectAutoIconMeta({ rootPath: dedupRepo, media, cache: cache2, fetchFn: flakyFetch, lookupFn: PUBLIC_DNS_LOOKUP, now: () => nowMs }),
    ));
    assert.equal(fetchCount, 2); // 1 page + 1 icon
    assert.ok(dedupResults.every((r) => r.icon === dedupResults[0].icon));

    // Max-3 concurrency semaphore across 6 distinct repos
    let active = 0;
    let maxObserved = 0;
    const semFetch: typeof fetch = async () => {
      active += 1;
      maxObserved = Math.max(maxObserved, active);
      await new Promise((r) => setTimeout(r, 25));
      active -= 1;
      return new Response('Not Found', { status: 404 });
    };
    const semRepos = Array.from({ length: 6 }, (_, i) => {
      const dir = path.join(root, `sem-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ homepage: `https://sem-${i}.example.com` }));
      return dir;
    });
    await Promise.all(semRepos.map((dir) => resolveProjectAutoIconMeta({
      rootPath: dir, media, cache: cache2, fetchFn: semFetch, lookupFn: PUBLIC_DNS_LOOKUP, now: () => nowMs,
    })));
    assert.ok(maxObserved <= 3, `Expected max 3 concurrent discoveries, observed ${maxObserved}`);
  });

  it('guards GET /api/projects/auto-icon for unknown/home/private/missing paths while allowing preview=1 and known projects', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const regRepo = path.join(root, 'registered-proj');
    const convRepo = path.join(root, 'conv-proj');
    const unknownRepo = path.join(root, 'unknown-proj');
    const plainFile = path.join(root, 'not-a-dir.txt');
    for (const d of [regRepo, convRepo, unknownRepo]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(regRepo, 'icon.png'), PNG_BASE);
    fs.writeFileSync(path.join(convRepo, 'icon.png'), PNG_ALT);
    fs.writeFileSync(path.join(unknownRepo, 'package.json'), JSON.stringify({ homepage: 'https://should-not-fetch.example.com' }));
    fs.writeFileSync(path.join(unknownRepo, 'icon.png'), PNG_BASE);
    fs.writeFileSync(plainFile, 'hello');

    const daemonStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    daemonStores.push(daemonStore);
    const media = new MediaService({ db: daemonStore.db, stateDir });
    const convs = [makeConv('c-1', convRepo)];
    const fakeFacade = {
      getHealth: () => ({ ok: true, keepDaemonAlive: true, daemonPid: process.pid, activeSessions: 0, latestSeq: 0, partnerCount: 0, stateDir, broker: { enabled: false, healthy: true, status: 'in-process', pid: null, url: null, activeSessions: 0 } }),
      getSettings: () => ({ defaultCwd: root }) as WorkbenchSettings,
      listConversations: () => convs,
      media,
      store: daemonStore,
    } as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(fakeFacade, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false, keepaliveMs: 0 });
    servers.push(server);
    const { baseUrl } = await server.start();

    const created = await reqJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST', body: JSON.stringify({ rootPath: regRepo, icon: 'emoji:🚀' }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data?.autoIcon, null);

    // Guard rejections
    assert.equal((await reqJson(`${baseUrl}/api/projects/auto-icon`)).status, 400);
    assert.equal((await reqJson(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(os.homedir())}`)).status, 403);
    assert.equal((await reqJson(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(path.join(stateDir, 'media'))}`)).status, 403);
    assert.equal((await reqJson(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(path.join(root, 'missing-dir'))}`)).status, 404);
    assert.equal((await reqJson(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(plainFile)}`)).status, 400);
    const unknownRes = await reqJson(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(unknownRepo)}`);
    assert.equal(unknownRes.status, 403);
    assert.equal(unknownRes.body.error?.code, 'UNKNOWN_PROJECT_PATH');

    // preview=1 permits unknown non-home, non-private local directory using local-only discovery
    const previewRes = await reqJson<ProjectAutoIconMeta>(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(unknownRepo)}&preview=1`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.data?.kind, 'local');

    // Known registered project + ProjectSummary.autoIconMeta even with manual icon set
    const regMetaRes = await reqJson<ProjectAutoIconMeta>(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(regRepo)}`);
    assert.equal(regMetaRes.status, 200);
    assert.equal(regMetaRes.body.data?.kind, 'local');
    const listed = await reqJson<{ projects: ProjectSummary[] }>(`${baseUrl}/api/projects`);
    const regSummary = listed.body.data?.projects.find((p) => p.rootPath === regRepo);
    assert.equal(regSummary?.autoIcon, null);
    assert.equal(regSummary?.autoIconMeta?.icon, regMetaRes.body.data?.icon);

    // Discovered project from active conversation is also allowed when preview !== 1
    const convMetaRes = await reqJson<ProjectAutoIconMeta>(`${baseUrl}/api/projects/auto-icon?rootPath=${encodeURIComponent(convRepo)}`);
    assert.equal(convMetaRes.status, 200);
    assert.equal(convMetaRes.body.data?.kind, 'local');

    // Verify ProjectService can construct directly with custom autoIconDeps
    const pStore = new ProjectStore({ db: daemonStore.db });
    projectStores.push(pStore);
    const svc = new ProjectService({ facade: fakeFacade, store: pStore, stateDir, allowAutoIconNetwork: false });
    const directMeta = await svc.getProjectAutoIcon(regRepo);
    assert.equal(directMeta.kind, 'local');
  });
});
