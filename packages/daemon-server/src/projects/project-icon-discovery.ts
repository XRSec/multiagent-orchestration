/**
 * Purpose: 4-stage bounded project auto-icon discovery waterfall (local configs, website, README sub-package, GitHub).
 * Context: Discovers project icons without eval/import of project JS or unsafe SVG rendering; reuses T141 SSRF-safe helpers.
 * Exports/Usage: Export discoverProjectIcon, discoverProjectIconOutcome, AUTO_ICON_CANDIDATES, MAX_AUTO_ICON_BYTES, and discovery types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../http/workspace-files-roots.ts, ../media/media-blob-store.ts, ../media/remote-media-fetcher.ts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ScannedIconSource } from '../contracts-media.ts';
import { isPathInsideRoot } from '../http/workspace-files-roots.ts';
import { sniffMediaImageType } from '../media/media-blob-store.ts';
import {
  discoverHtmlIconCandidates, extractLargestPngFromIco, extractManifestUrl,
  fetchRemoteBytesSafe, parseWebManifestIcons,
  type DiscoveredIconCandidate, type FetchRemoteBytesResult, type RemoteMediaFetcherDeps,
} from '../media/remote-media-fetcher.ts';

export type ProjectAutoIconKind = 'local' | 'website' | 'github' | 'none';
export const MAX_AUTO_ICON_BYTES = 2 * 1024 * 1024;
export const MAX_REMOTE_ICON_BYTES = 1 * 1024 * 1024;
export const DEFAULT_DISCOVERY_BUDGET_MS = 15_000;
const REMOTE_ICON_TIMEOUT_MS = 4_000, REMOTE_MAX_REDIRECTS = 4, MAX_STAGE1_CANDIDATES = 32;
const MAX_README_LINKS = 8, MAX_SITE_PROBES = 6, MAX_CONFIG_BYTES = 256 * 1024, MAX_MANIFEST_BYTES = 512 * 1024;
const README_SLICE_BYTES = 32 * 1024, GIT_CONFIG_TIMEOUT_MS = 2_000;

export const AUTO_ICON_CANDIDATES = [
  'public/apple-touch-icon.png', 'public/icon.png', 'public/favicon.png', 'app/icon.png', 'src/app/icon.png',
  'assets/icon.png', 'assets/images/icon.png', 'resources/icon.png', 'build/icon.png', 'icon.png', 'favicon.png',
  'public/favicon.ico', 'favicon.ico', 'src-tauri/icons/128x128@2x.png', 'src-tauri/icons/128x128.png',
  'src-tauri/icons/icon.png', 'packages/desktop/src-tauri/icons/128x128.png', 'apps/desktop/resources/icon.png', 'apps/mobile/assets/icon.png',
] as const;

const TAURI_CONFIG_PATHS = ['tauri.conf.json', 'src-tauri/tauri.conf.json', 'packages/desktop/src-tauri/tauri.conf.json'] as const;
const TAURI_PRIORITY = ['128x128@2x.png', '128x128.png', 'icon.png', 'icon.ico'] as const;
const WEB_MANIFEST_PATHS = ['manifest.webmanifest', 'manifest.json', 'public/manifest.webmanifest', 'public/manifest.json'] as const;
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'api.github.com']);
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;
const MD_LINK_RE = /(?<!!)\[[^\]\n]{1,256}\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
const GITHUB_SLUG_RE = /github\.com[/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[#/?\s]|$)/i;
const GITHUB_SHORTHAND_RE = /^github:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/i;
const SOURCE_PRIORITY: Record<ScannedIconSource, number> = {
  direct: 100, 'apple-touch-icon': 90, manifest: 80, 'link-icon': 70, 'og-image': 50, 'twitter-image': 40, 'favicon-probe': 30,
};

export interface DiscoverProjectIconOptions extends RemoteMediaFetcherDeps {
  readonly rootPath: string; readonly allowNetwork?: boolean; readonly budgetMs?: number;
}
export interface DiscoveredProjectIcon {
  readonly bytes: Buffer; readonly source: string; readonly kind: Exclude<ProjectAutoIconKind, 'none'>;
  readonly candidate: boolean; readonly localRealPath: string | null; readonly mtimeMs: number | null;
}
export interface DiscoverProjectIconOutcome { readonly result: DiscoveredProjectIcon | null; readonly hadTransientError: boolean; }
type JsonObject = Record<string, unknown>;

const toPosixRel = (root: string, target: string): string => path.relative(root, target).split(path.sep).join('/');
const remainingBudgetMs = (deadlineMs: number): number => Math.max(0, deadlineMs - Date.now());
const asString = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
const asObject = (v: unknown): JsonObject | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : null);
const safeRealpath = async (p: string): Promise<string | null> => { try { return await fs.promises.realpath(p); } catch { return null; } };
const safeStat = async (p: string): Promise<fs.Stats | null> => { try { return await fs.promises.stat(p); } catch { return null; } };
const safeLstat = async (p: string): Promise<fs.Stats | null> => { try { return await fs.promises.lstat(p); } catch { return null; } };

export function normalizeAcceptedIconBytes(bytes: Buffer): Buffer | null {
  if (bytes.byteLength === 0) return null;
  if (sniffMediaImageType(bytes)) return bytes;
  const embeddedPng = extractLargestPngFromIco(bytes);
  if (embeddedPng && sniffMediaImageType(embeddedPng)?.ext === 'png') return embeddedPng;
  // media-blob-store only supports PNG/JPEG/WebP; reject active/unsafe SVGs, static SVGs, and GIFs cleanly.
  return null;
}

async function readBoundedTextFile(canonicalRoot: string, relPath: string, maxBytes: number): Promise<string | null> {
  if (!relPath || relPath.includes('\0')) return null;
  const joined = path.resolve(canonicalRoot, relPath);
  if ((joined !== canonicalRoot && !isPathInsideRoot(canonicalRoot, joined)) || !(await safeLstat(joined))) return null;
  const realPath = await safeRealpath(joined);
  if (!realPath || !isPathInsideRoot(canonicalRoot, realPath)) return null;
  const stat = await safeStat(realPath);
  if (!stat || !stat.isFile() || stat.size === 0) return null;
  const fh = await fs.promises.open(realPath, 'r').catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(Math.min(stat.size, maxBytes));
    const { bytesRead } = await fh.read(buf, 0, buf.byteLength, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return null; } finally { await fh.close().catch(() => undefined); }
}

async function readJsonObject(canonicalRoot: string, relPath: string): Promise<JsonObject | null> {
  const text = await readBoundedTextFile(canonicalRoot, relPath, MAX_CONFIG_BYTES);
  if (!text) return null;
  try { return asObject(JSON.parse(text)); } catch { return null; }
}

function joinPosixRel(baseRel: string, childRel: string): string {
  const trimmed = childRel.trim();
  if (!trimmed || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return '';
  const clean = trimmed.replace(/^\/+/, '').replace(/^\.\//, '');
  if (!clean || clean.includes('\0')) return '';
  return baseRel ? path.posix.normalize(path.posix.join(baseRel, clean)) : path.posix.normalize(clean);
}

function rankTauriIcons(rawIcons: readonly unknown[]): string[] {
  const scoreOf = (entry: string): number => {
    const idx = TAURI_PRIORITY.indexOf(path.posix.basename(entry).toLowerCase() as (typeof TAURI_PRIORITY)[number]);
    return idx >= 0 ? idx : TAURI_PRIORITY.length;
  };
  return rawIcons.map(asString).filter((s): s is string => s !== null).sort((a, b) => scoreOf(a) - scoreOf(b));
}

function pushConfigCandidates(searchRel: string, appJson: JsonObject | null, pkgJson: JsonObject | null, out: string[]): void {
  const build = asObject(pkgJson?.build);
  const raw = [
    asString(asObject(appJson?.expo)?.icon), asString(appJson?.icon),
    asString(pkgJson?.icon), asString(build?.icon), asString(asObject(build?.mac)?.icon),
  ];
  for (const item of raw) { if (item) out.push(joinPosixRel(searchRel, item)); }
}

async function collectTauriCandidates(canonicalRoot: string, searchRel: string, out: string[]): Promise<void> {
  for (const confRel of TAURI_CONFIG_PATHS) {
    const fullRel = joinPosixRel(searchRel, confRel);
    const bundle = asObject((await readJsonObject(canonicalRoot, fullRel))?.bundle);
    if (!Array.isArray(bundle?.icon)) continue;
    const base = path.posix.dirname(fullRel);
    for (const entry of rankTauriIcons(bundle.icon)) out.push(joinPosixRel(base === '.' ? '' : base, entry));
  }
}

async function collectManifestCandidates(canonicalRoot: string, searchRel: string, out: string[]): Promise<void> {
  for (const manRel of WEB_MANIFEST_PATHS) {
    const fullRel = joinPosixRel(searchRel, manRel);
    const parsed = await readJsonObject(canonicalRoot, fullRel);
    if (!Array.isArray(parsed?.icons)) continue;
    const base = path.posix.dirname(fullRel);
    for (const iconItem of parsed.icons.slice(0, 6)) {
      const src = asString(asObject(iconItem)?.src);
      if (src) out.push(joinPosixRel(base === '.' ? '' : base, src));
    }
  }
}

async function buildStage1Candidates(
  canonicalRoot: string, searchRel: string, appJson: JsonObject | null, pkgJson: JsonObject | null,
): Promise<string[]> {
  const raw: string[] = [];
  pushConfigCandidates(searchRel, appJson, pkgJson, raw);
  await collectTauriCandidates(canonicalRoot, searchRel, raw);
  await collectManifestCandidates(canonicalRoot, searchRel, raw);
  for (const fallback of AUTO_ICON_CANDIDATES) raw.push(joinPosixRel(searchRel, fallback));
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const c of raw) {
    if (!c || c.startsWith('..') || path.posix.isAbsolute(c) || seen.has(c)) continue;
    seen.add(c);
    deduped.push(c);
    if (deduped.length >= MAX_STAGE1_CANDIDATES) break;
  }
  return deduped;
}

async function readValidLocalIcon(canonicalRoot: string, relCandidate: string): Promise<DiscoveredProjectIcon | null> {
  const joined = path.resolve(canonicalRoot, relCandidate);
  if (!isPathInsideRoot(canonicalRoot, joined) || !(await safeLstat(joined))) return null;
  const realPath = await safeRealpath(joined);
  if (!realPath || !isPathInsideRoot(canonicalRoot, realPath)) return null;
  const stat = await safeStat(realPath);
  if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > MAX_AUTO_ICON_BYTES) return null;
  try {
    const bytes = await fs.promises.readFile(realPath);
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_AUTO_ICON_BYTES) return null;
    const normalized = normalizeAcceptedIconBytes(bytes);
    if (!normalized) return null;
    return { bytes: normalized, source: toPosixRel(canonicalRoot, joined), kind: 'local', candidate: false, localRealPath: realPath, mtimeMs: stat.mtimeMs };
  } catch { return null; }
}

async function runStage1Local(
  canonicalRoot: string, searchRel: string, appJson: JsonObject | null, pkgJson: JsonObject | null,
): Promise<DiscoveredProjectIcon | null> {
  for (const rel of await buildStage1Candidates(canonicalRoot, searchRel, appJson, pkgJson)) {
    const hit = await readValidLocalIcon(canonicalRoot, rel);
    if (hit) return hit;
  }
  return null;
}

function parseSafeWebsiteHomepageUrl(raw: unknown): URL | null {
  const trimmed = asString(raw);
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    return host && !GITHUB_HOSTS.has(host) ? url : null;
  } catch { return null; }
}

function rankWebsiteCandidates(raw: readonly DiscoveredIconCandidate[]): DiscoveredIconCandidate[] {
  const byUrl = new Map<string, DiscoveredIconCandidate>();
  const scoreOf = (c: DiscoveredIconCandidate) => SOURCE_PRIORITY[c.source] * 1000 + c.declaredSize;
  for (const item of raw) {
    const prev = byUrl.get(item.url);
    if (!prev || scoreOf(item) > scoreOf(prev)) byUrl.set(item.url, item);
  }
  return [...byUrl.values()].sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, MAX_SITE_PROBES);
}

async function fetchRemoteBounded(
  url: string | URL, deps: RemoteMediaFetcherDeps, deadlineMs: number, maxBytes: number, accept?: string,
): Promise<{ res: FetchRemoteBytesResult | null; transient: boolean }> {
  const budget = remainingBudgetMs(deadlineMs);
  if (budget <= 0) return { res: null, transient: true };
  try {
    const res = await fetchRemoteBytesSafe(url, {
      ...deps, maxBytes, timeoutMs: Math.min(REMOTE_ICON_TIMEOUT_MS, budget), maxRedirects: REMOTE_MAX_REDIRECTS, accept,
    });
    if (res.status >= 500 || res.status === 429) return { res: null, transient: true };
    return res.status >= 200 && res.status < 300 ? { res, transient: false } : { res: null, transient: res.status === 403 && Boolean(accept) };
  } catch { return { res: null, transient: true }; }
}

async function collectSiteCandidatesFromPage(pageRes: FetchRemoteBytesResult, deps: RemoteMediaFetcherDeps, deadlineMs: number): Promise<DiscoveredIconCandidate[]> {
  const origin = new URL(pageRes.url).origin;
  const html = pageRes.bytes.toString('utf8');
  const manifestUrl = extractManifestUrl(html, pageRes.url);
  const manifestRes = manifestUrl ? (await fetchRemoteBounded(manifestUrl, deps, deadlineMs, MAX_MANIFEST_BYTES)).res : null;
  return rankWebsiteCandidates([
    ...discoverHtmlIconCandidates(html, pageRes.url),
    ...(manifestRes ? parseWebManifestIcons(manifestRes.bytes.toString('utf8'), manifestRes.url) : []),
    { url: `${origin}/apple-touch-icon.png`, source: 'favicon-probe', label: 'apple-touch-icon.png', declaredSize: 180 },
    { url: `${origin}/favicon.ico`, source: 'favicon-probe', label: 'favicon.ico', declaredSize: 32 },
  ]);
}

async function discoverWebsiteIcon(
  homepageUrl: URL, deps: RemoteMediaFetcherDeps, deadlineMs: number,
): Promise<{ result: DiscoveredProjectIcon | null; transient: boolean }> {
  const page = await fetchRemoteBounded(homepageUrl, deps, deadlineMs, MAX_REMOTE_ICON_BYTES);
  if (!page.res) return { result: null, transient: page.transient };
  const origin = new URL(page.res.url).origin;
  const direct = normalizeAcceptedIconBytes(page.res.bytes);
  if (direct) return { result: { bytes: direct, source: origin, kind: 'website', candidate: false, localRealPath: null, mtimeMs: null }, transient: false };

  let transient = false;
  for (const cand of await collectSiteCandidatesFromPage(page.res, deps, deadlineMs)) {
    const probed = await fetchRemoteBounded(cand.url, deps, deadlineMs, MAX_REMOTE_ICON_BYTES);
    transient = transient || probed.transient;
    const normalized = probed.res ? normalizeAcceptedIconBytes(probed.res.bytes) : null;
    if (normalized) return { result: { bytes: normalized, source: origin, kind: 'website', candidate: false, localRealPath: null, mtimeMs: null }, transient: false };
  }
  return { result: null, transient };
}

function normalizeReadmeSubDir(rawHref: string): string | null {
  const noQuery = rawHref.split('#')[0]?.split('?')[0]?.trim() ?? '';
  if (!noQuery || noQuery.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(noQuery) || /^[A-Za-z]:/.test(noQuery) || IMAGE_EXT_RE.test(noQuery)) return null;
  const stripped = noQuery.replace(/^\.\//, '').replace(/\/(?:README\.md|package\.json)$/i, '').replace(/\/+$/, '');
  return !stripped || stripped === '.' || stripped.split('/').some((seg) => seg === '..' || seg === '') ? null : stripped;
}

function extractReadmeLinkedSubDirs(readmeText: string): string[] {
  const dirs: string[] = [], seen = new Set<string>();
  MD_LINK_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = MD_LINK_RE.exec(readmeText)) !== null;) {
    const subDir = normalizeReadmeSubDir(match[1]);
    if (!subDir || seen.has(subDir)) continue;
    seen.add(subDir);
    dirs.push(subDir);
    if (dirs.length >= MAX_README_LINKS) break;
  }
  return dirs;
}

async function runStage3ReadmeFallback(canonicalRoot: string): Promise<DiscoveredProjectIcon | null> {
  const readme = await readBoundedTextFile(canonicalRoot, 'README.md', README_SLICE_BYTES);
  if (!readme) return null;
  const rootBase = path.basename(canonicalRoot).toLowerCase();
  const matches: { subDir: string; pkgJson: JsonObject }[] = [];
  for (const subDir of extractReadmeLinkedSubDirs(readme)) {
    const pkgJson = await readJsonObject(canonicalRoot, path.posix.join(subDir, 'package.json'));
    const unscoped = asString(pkgJson?.name)?.split('/').pop()?.toLowerCase();
    if (pkgJson && unscoped === rootBase) matches.push({ subDir, pkgJson });
  }
  if (matches.length !== 1) return null;
  const { subDir, pkgJson } = matches[0];
  return runStage1Local(canonicalRoot, subDir, await readJsonObject(canonicalRoot, path.posix.join(subDir, 'app.json')), pkgJson);
}

function parseGithubSlug(raw: unknown): { owner: string; repo: string } | null {
  const str = asString(raw);
  const match = str ? (GITHUB_SLUG_RE.exec(str) ?? GITHUB_SHORTHAND_RE.exec(str)) : null;
  const owner = match?.[1], repo = match?.[2]?.replace(/\.git$/i, '');
  return owner && repo ? { owner, repo } : null;
}

function parseOriginUrlFromGitConfigText(text: string): string | null {
  let inOrigin = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) { inOrigin = /^\[remote\s+"origin"\]$/i.test(line); continue; }
    if (inOrigin) { const m = /^url\s*=\s*(.+)$/.exec(line); if (m?.[1]) return m[1].trim(); }
  }
  return null;
}

async function resolveGithubRepoSlug(canonicalRoot: string, pkgJson: JsonObject | null): Promise<{ owner: string; repo: string } | null> {
  const repoField = pkgJson?.repository;
  const fromPkg = parseGithubSlug(typeof repoField === 'string' ? repoField : asObject(repoField)?.url);
  if (fromPkg) return fromPkg;
  const gitCfg = await readBoundedTextFile(canonicalRoot, '.git/config', MAX_CONFIG_BYTES);
  const fromCfg = gitCfg ? parseGithubSlug(parseOriginUrlFromGitConfigText(gitCfg)) : null;
  if (fromCfg) return fromCfg;
  const rawOrigin = await new Promise<string | null>((resolve) => {
    execFile('git', ['-C', canonicalRoot, 'config', '--local', '--get', 'remote.origin.url'], { encoding: 'utf8', timeout: GIT_CONFIG_TIMEOUT_MS }, (err, stdout) => {
      resolve(err ? null : asString(stdout));
    });
  });
  return parseGithubSlug(rawOrigin);
}

async function runStage4Github(
  canonicalRoot: string, pkgJson: JsonObject | null, deps: RemoteMediaFetcherDeps, deadlineMs: number,
): Promise<{ result: DiscoveredProjectIcon | null; transient: boolean }> {
  const slug = await resolveGithubRepoSlug(canonicalRoot, pkgJson);
  if (!slug) return { result: null, transient: false };
  const api = await fetchRemoteBounded(`https://api.github.com/repos/${slug.owner}/${slug.repo}`, deps, deadlineMs, MAX_REMOTE_ICON_BYTES, 'application/vnd.github+json');
  if (!api.res) return { result: null, transient: api.transient };
  let meta: JsonObject | null = null;
  try { meta = asObject(JSON.parse(api.res.bytes.toString('utf8'))); } catch { return { result: null, transient: false }; }
  const websiteUrl = parseSafeWebsiteHomepageUrl(meta?.homepage);
  if (websiteUrl) {
    const siteHit = await discoverWebsiteIcon(websiteUrl, deps, deadlineMs);
    if (siteHit.result) return siteHit;
  }
  const avatarUrl = asString(asObject(meta?.owner)?.avatar_url);
  if (!avatarUrl?.startsWith('https://')) return { result: null, transient: false };
  const avatar = await fetchRemoteBounded(avatarUrl, deps, deadlineMs, MAX_REMOTE_ICON_BYTES);
  const bytes = avatar.res ? normalizeAcceptedIconBytes(avatar.res.bytes) : null;
  return bytes
    ? { result: { bytes, source: `https://github.com/${slug.owner}`, kind: 'github', candidate: true, localRealPath: null, mtimeMs: null }, transient: false }
    : { result: null, transient: avatar.transient };
}

export async function discoverProjectIconOutcome(options: DiscoverProjectIconOptions): Promise<DiscoverProjectIconOutcome> {
  const canonicalRoot = await safeRealpath(options.rootPath);
  if (!canonicalRoot) return { result: null, hadTransientError: false };
  const deadlineMs = Date.now() + (options.budgetMs ?? DEFAULT_DISCOVERY_BUDGET_MS);
  const allowNetwork = options.allowNetwork ?? true;
  const deps: RemoteMediaFetcherDeps = { fetchFn: options.fetchFn, lookupFn: options.lookupFn };
  const [appJson, pkgJson] = await Promise.all([readJsonObject(canonicalRoot, 'app.json'), readJsonObject(canonicalRoot, 'package.json')]);
  const stage1 = await runStage1Local(canonicalRoot, '', appJson, pkgJson);
  if (stage1) return { result: stage1, hadTransientError: false };
  let hadTransientError = false;
  const homepageUrl = allowNetwork ? parseSafeWebsiteHomepageUrl(pkgJson?.homepage) : null;
  if (homepageUrl) {
    const stage2 = await discoverWebsiteIcon(homepageUrl, deps, deadlineMs);
    if (stage2.result) return { result: stage2.result, hadTransientError: false };
    hadTransientError = stage2.transient;
  }
  if (!pkgJson && !appJson) {
    const stage3 = await runStage3ReadmeFallback(canonicalRoot);
    if (stage3) return { result: stage3, hadTransientError: false };
  }
  if (!allowNetwork) return { result: null, hadTransientError };
  const stage4 = await runStage4Github(canonicalRoot, pkgJson, deps, deadlineMs);
  return { result: stage4.result, hadTransientError: hadTransientError || stage4.transient };
}

export async function discoverProjectIcon(options: DiscoverProjectIconOptions): Promise<DiscoveredProjectIcon | null> {
  return (await discoverProjectIconOutcome(options)).result;
}
