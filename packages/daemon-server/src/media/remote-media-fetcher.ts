/**
 * Purpose: SSRF-safe remote URL image fetcher, ICO/SVG/GIF sniffer, and website icon scanner for mbot-media.
 * Context: Ensures remote URLs act purely as acquisition sources before local MediaBlobStore + MediaLedger persistence.
 * Exports/Usage: Export normalizeRemoteMediaUrl, isPrivateOrReservedIp, assertSafeRemoteHost, scanRemoteMediaIcons, and fetchRemoteMediaForImport.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:dns/promises, node:net, ../contracts-media.ts, and ./media-blob-store.ts.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import { MAX_MEDIA_IMAGE_BYTES, MediaError, type ScanMediaIconsResult, type ScannedIconCandidate, type ScannedIconSource } from '../contracts-media.ts';
import { extractImageDimensions, sniffMediaImageType, type ImageDimensions } from './media-blob-store.ts';

const DEFAULT_FETCH_TIMEOUT_MS = 10_000, ICON_PROBE_TIMEOUT_MS = 4_500, MAX_REDIRECT_HOPS = 5, MAX_SCAN_PROBES = 6;
const MAX_MANIFEST_BYTES = 512 * 1024, NATIVE_PREVIEW_LIMIT = 384 * 1024, NON_NATIVE_PREVIEW_LIMIT = 512 * 1024;
const USER_AGENT = 'MBot-Media-Fetcher/1.0';
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const NON_HTTP_PREFIX_RE = /^(?:data|javascript|vbscript|file|blob|about|mailto):/i;
const LINK_TAG_RE = /<link\b[^>]*>/gi, META_TAG_RE = /<meta\b[^>]*>/gi;
const HTML_ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal'] as const;

export interface RemoteDnsRecord { readonly address: string; readonly family?: number; }
export type RemoteDnsLookupFn = (hostname: string) => Promise<readonly RemoteDnsRecord[]>;
export interface RemoteMediaFetcherDeps { readonly fetchFn?: typeof fetch; readonly lookupFn?: RemoteDnsLookupFn; }
export interface FetchRemoteBytesOptions extends RemoteMediaFetcherDeps { readonly maxBytes?: number; readonly timeoutMs?: number; readonly maxRedirects?: number; readonly accept?: string; }
export interface FetchRemoteBytesResult { readonly url: string; readonly status: number; readonly contentType: string; readonly bytes: Buffer; }
export type SniffedExtendedImage =
  | { readonly kind: 'native'; readonly ext: 'png' | 'jpg' | 'webp'; readonly mimeType: string; readonly embeddedPng: null }
  | { readonly kind: 'ico'; readonly ext: 'ico'; readonly mimeType: 'image/x-icon'; readonly embeddedPng: Buffer | null }
  | { readonly kind: 'svg'; readonly ext: 'svg'; readonly mimeType: 'image/svg+xml'; readonly embeddedPng: null }
  | { readonly kind: 'gif'; readonly ext: 'gif'; readonly mimeType: 'image/gif'; readonly embeddedPng: null };
export interface DiscoveredIconCandidate { readonly url: string; readonly source: ScannedIconSource; readonly label: string; readonly declaredSize: number; }
export type FetchedRemoteMediaImport =
  | { readonly kind: 'native-bytes'; readonly bytes: Buffer; readonly suggestedLabel: string | null }
  | { readonly kind: 'transcode'; readonly dataUrl: string; readonly mimeType: string; readonly suggestedLabel: string | null };

const SOURCE_PRIORITY: Record<ScannedIconSource, number> = {
  direct: 100, 'apple-touch-icon': 90, manifest: 80, 'link-icon': 70, 'og-image': 50, 'twitter-image': 40, 'favicon-probe': 30,
};

function ipv4BytesToInt(a: number, b: number, c: number, d: number): number {
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function cidrEntry(a: number, b: number, c: number, d: number, prefix: number): readonly [number, number] {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return [(ipv4BytesToInt(a, b, c, d) & mask) >>> 0, mask];
}

const PRIVATE_IPV4_CIDRS: ReadonlyArray<readonly [number, number]> = [
  cidrEntry(0, 0, 0, 0, 8), cidrEntry(10, 0, 0, 0, 8), cidrEntry(100, 64, 0, 0, 10),
  cidrEntry(127, 0, 0, 0, 8), cidrEntry(169, 254, 0, 0, 16), cidrEntry(172, 16, 0, 0, 12),
  cidrEntry(192, 0, 0, 0, 24), cidrEntry(192, 168, 0, 0, 16), cidrEntry(198, 18, 0, 0, 15), cidrEntry(224, 0, 0, 0, 3),
];

function parseAndValidateHttpUrl(withScheme: string): URL {
  let parsed: URL;
  try { parsed = new URL(withScheme); } catch { throw new MediaError(400, 'REMOTE_INVALID_URL', 'Malformed URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new MediaError(400, 'REMOTE_INVALID_URL', 'Only http:// and https:// URLs with a valid host are allowed.');
  }
  if (parsed.username || parsed.password) throw new MediaError(400, 'REMOTE_INVALID_URL', 'URLs with embedded credentials are not allowed.');
  return parsed;
}

export function normalizeRemoteMediaUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('//') || NON_HTTP_PREFIX_RE.test(trimmed)) {
    throw new MediaError(400, 'REMOTE_INVALID_URL', 'Please enter a valid http(s) URL or domain name.');
  }
  if (EXPLICIT_SCHEME_RE.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    throw new MediaError(400, 'REMOTE_INVALID_URL', 'Only http:// and https:// URLs are supported.');
  }
  return parseAndValidateHttpUrl(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  const addr = ipv4BytesToInt(a, b, c, d);
  return PRIVATE_IPV4_CIDRS.some(([netAddr, mask]) => ((addr & mask) >>> 0) === netAddr);
}

function appendIpv4TailHextets(right: string[]): boolean {
  if (right.length === 0 || !right[right.length - 1].includes('.')) return true;
  const octets = right.pop()!.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  right.push(((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16));
  return true;
}

function padIpv6Groups(left: string[], right: string[], hasDoubleColon: boolean): number[] | null {
  const missing = 8 - left.length - right.length;
  if ((!hasDoubleColon && missing !== 0) || (hasDoubleColon && missing < 1)) return null;
  const hextets = [...left, ...Array<string>(missing).fill('0'), ...right].map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? Number.parseInt(g, 16) : -1));
  return hextets.some((n) => n < 0) ? null : hextets;
}

function expandIpv6Hextets(ip: string): number[] | null {
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts[1] ? parts[1].split(':') : [];
  if ((parts.length === 1 && left.some((s) => s.includes('.'))) || !appendIpv4TailHextets(right)) return null;
  return padIpv6Groups(left, right, parts.length === 2);
}

function isPrivateIpv6Hextets(h: number[]): boolean {
  const zeroHead = h.slice(0, 5).every((v) => v === 0);
  if (zeroHead && h[5] === 0 && h[6] === 0 && h[7] <= 1) return true;
  if (zeroHead && (h[5] === 0xffff || h[5] === 0)) {
    return isPrivateIpv4Octets(h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff);
  }
  const lead = h[0];
  return (lead & 0xfe00) === 0xfc00 || (lead & 0xffc0) === 0xfe80 || (lead & 0xff00) === 0xff00;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(cleaned)) {
    const [a, b, c, d] = cleaned.split('.').map(Number);
    return isPrivateIpv4Octets(a, b, c, d);
  }
  if (!net.isIPv6(cleaned)) return false;
  const hextets = expandIpv6Hextets(cleaned);
  return hextets ? isPrivateIpv6Hextets(hextets) : true;
}

async function defaultDnsLookup(hostname: string): Promise<readonly RemoteDnsRecord[]> {
  return dnsLookup(hostname, { all: true });
}

async function lookupRemoteRecords(host: string, lookupFn: RemoteDnsLookupFn): Promise<readonly RemoteDnsRecord[]> {
  try {
    const records = await lookupFn(host);
    if (records.length === 0) throw new MediaError(502, 'REMOTE_FETCH_FAILED', `No DNS records found for host: ${host}`);
    return records;
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError(502, 'REMOTE_FETCH_FAILED', `DNS resolution failed for host: ${host}`);
  }
}

export async function assertSafeRemoteHost(url: URL, lookupFn: RemoteDnsLookupFn = defaultDnsLookup): Promise<void> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new MediaError(403, 'SSRF_BLOCKED', `Blocked restricted remote host: ${url.hostname}`);
  }
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) throw new MediaError(403, 'SSRF_BLOCKED', `Blocked private or reserved IP address: ${host}`);
    return;
  }
  for (const record of await lookupRemoteRecords(host, lookupFn)) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new MediaError(403, 'SSRF_BLOCKED', `Blocked DNS resolution to private IP (${record.address}) for ${host}`);
    }
  }
}

function readIcoPngEntry(bytes: Buffer, idx: number, dirEnd: number): { frame: Buffer; score: number } | null {
  const off = 6 + idx * 16;
  const size = bytes.readUInt32LE(off + 8);
  const imgOff = bytes.readUInt32LE(off + 12);
  if (imgOff < dirEnd || size < 24 || imgOff + size > bytes.byteLength) return null;
  const frame = bytes.subarray(imgOff, imgOff + size);
  if (sniffMediaImageType(frame)?.ext !== 'png') return null;
  const dims = extractImageDimensions(frame, 'png');
  return { frame, score: (dims.width ?? (bytes[off] || 256)) * (dims.height ?? (bytes[off + 1] || 256)) };
}

function isIcoDirectoryHeader(bytes: Buffer): boolean {
  return bytes.byteLength >= 6 && bytes.readUInt16LE(0) === 0 && bytes.readUInt16LE(2) === 1;
}

export function extractLargestPngFromIco(bytes: Buffer): Buffer | null {
  if (!isIcoDirectoryHeader(bytes)) return null;
  const count = bytes.readUInt16LE(4);
  const dirEnd = 6 + count * 16;
  if (count === 0 || dirEnd > bytes.byteLength) return null;
  let best: { frame: Buffer; score: number } | null = null;
  for (let i = 0; i < count; i += 1) {
    const candidate = readIcoPngEntry(bytes, i, dirEnd);
    if (candidate && (!best || candidate.score > best.score)) best = candidate;
  }
  return best ? Buffer.from(best.frame) : null;
}

function isSafeSvgPayload(bytes: Buffer, contentType?: string): boolean {
  if (contentType?.toLowerCase().includes('text/html')) return false;
  let head = bytes.subarray(0, 1024).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  head = head.replace(/^<\?xml[\s\S]*?\?>\s*/i, '').replace(/^(?:<!--[\s\S]*?-->\s*)+/, '').replace(/^<!DOCTYPE\s+svg\b[^>]*>\s*/i, '');
  return !/^<!doctype\s+html\b|^<html\b/i.test(head) && /^<svg(?=[\s>/])/i.test(head);
}

export function sniffExtendedImageType(bytes: Buffer, contentType?: string): SniffedExtendedImage | null {
  const native = sniffMediaImageType(bytes);
  if (native) return { kind: 'native', ext: native.ext, mimeType: native.mimeType, embeddedPng: null };
  if (bytes.byteLength >= 6 && bytes.readUInt16LE(0) === 0 && bytes.readUInt16LE(2) === 1 && bytes.readUInt16LE(4) > 0) {
    return { kind: 'ico', ext: 'ico', mimeType: 'image/x-icon', embeddedPng: extractLargestPngFromIco(bytes) };
  }
  const head6 = bytes.byteLength >= 6 ? bytes.subarray(0, 6).toString('ascii') : '';
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return { kind: 'gif', ext: 'gif', mimeType: 'image/gif', embeddedPng: null };
  return isSafeSvgPayload(bytes, contentType) ? { kind: 'svg', ext: 'svg', mimeType: 'image/svg+xml', embeddedPng: null } : null;
}

function parseHtmlAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  HTML_ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_ATTR_RE.exec(tag)) !== null) attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  return attrs;
}

function resolveHttpUrl(raw: string | undefined, baseUrl: string): string | null {
  if (!raw?.trim()) return null;
  try {
    const resolved = new URL(raw.trim(), baseUrl);
    return ['http:', 'https:'].includes(resolved.protocol) ? resolved.toString() : null;
  } catch { return null; }
}

function parseDeclaredIconSize(sizes: string | undefined): number {
  if (!sizes) return 0;
  let max = 0;
  for (const token of sizes.toLowerCase().split(/\s+/)) {
    if (token === 'any') { max = Math.max(max, 512); continue; }
    const m = /^(\d+)x(\d+)$/.exec(token);
    if (m) max = Math.max(max, Number(m[1]), Number(m[2]));
  }
  return max;
}

function classifyLinkSource(relAttr: string | undefined): ScannedIconSource | null {
  if (!relAttr) return null;
  const tokens = relAttr.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.includes('apple-touch-icon') || tokens.includes('apple-touch-icon-precomposed')) return 'apple-touch-icon';
  return tokens.includes('icon') || tokens.includes('mask-icon') ? 'link-icon' : null;
}

function extractMetaCandidates(html: string, baseUrl: string): DiscoveredIconCandidate[] {
  const out: DiscoveredIconCandidate[] = [];
  for (const tag of html.match(META_TAG_RE) ?? []) {
    const attrs = parseHtmlAttributes(tag);
    const key = (attrs.property ?? attrs.name ?? '').toLowerCase();
    const url = resolveHttpUrl(attrs.content, baseUrl);
    if (!url) continue;
    if (['og:image', 'og:image:url', 'og:image:secure_url'].includes(key)) out.push({ url, source: 'og-image', label: 'og:image', declaredSize: 0 });
    else if (key === 'twitter:image' || key === 'twitter:image:src') out.push({ url, source: 'twitter-image', label: 'twitter:image', declaredSize: 0 });
  }
  return out;
}

export function discoverHtmlIconCandidates(html: string, baseUrl: string): DiscoveredIconCandidate[] {
  const candidates: DiscoveredIconCandidate[] = [];
  for (const tag of html.match(LINK_TAG_RE) ?? []) {
    const attrs = parseHtmlAttributes(tag);
    const source = classifyLinkSource(attrs.rel);
    const url = resolveHttpUrl(attrs.href, baseUrl);
    if (source && url) candidates.push({ url, source, label: attrs.rel ?? source, declaredSize: parseDeclaredIconSize(attrs.sizes) });
  }
  return [...candidates, ...extractMetaCandidates(html, baseUrl)];
}

export function extractManifestUrl(html: string, baseUrl: string): string | null {
  for (const tag of html.match(LINK_TAG_RE) ?? []) {
    const attrs = parseHtmlAttributes(tag);
    if ((attrs.rel ?? '').toLowerCase().split(/\s+/).includes('manifest')) {
      const resolved = resolveHttpUrl(attrs.href, baseUrl);
      if (resolved) return resolved;
    }
  }
  return null;
}

export function parseWebManifestIcons(jsonText: string, manifestUrl: string): DiscoveredIconCandidate[] {
  try {
    const parsed = JSON.parse(jsonText) as { icons?: Array<{ src?: unknown; sizes?: unknown }> };
    if (!Array.isArray(parsed?.icons)) return [];
    return parsed.icons.flatMap((icon) => {
      const url = typeof icon?.src === 'string' ? resolveHttpUrl(icon.src, manifestUrl) : null;
      if (!url) return [];
      const sizes = typeof icon.sizes === 'string' ? icon.sizes : undefined;
      return [{ url, source: 'manifest' as const, label: sizes ? `manifest ${sizes}` : 'manifest icon', declaredSize: parseDeclaredIconSize(sizes) }];
    });
  } catch {
    return [];
  }
}

async function readResponseWithCap(res: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new MediaError(413, 'MEDIA_TOO_LARGE', `Remote payload exceeds ${maxBytes} bytes limit.`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new MediaError(413, 'MEDIA_TOO_LARGE', `Remote payload exceeds ${maxBytes} bytes limit.`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new MediaError(413, 'MEDIA_TOO_LARGE', `Remote payload exceeds ${maxBytes} bytes limit.`); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total);
}

async function executeTimedHop(url: URL, options: FetchRemoteBytesOptions): Promise<Response> {
  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, ...(options.accept ? { Accept: options.accept } : {}) };
    return await fetchFn(url.toString(), { method: 'GET', redirect: 'manual', signal: controller.signal, headers });
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError(502, 'REMOTE_FETCH_FAILED', err instanceof Error ? err.message : 'Remote fetch failed.');
  } finally { clearTimeout(timer); }
}

async function resolveRedirectUrl(res: Response, hop: number, maxRedirects: number, currentUrl: URL): Promise<URL> {
  const loc = res.headers.get('location');
  await res.body?.cancel().catch(() => {});
  if (!loc) throw new MediaError(502, 'REMOTE_FETCH_FAILED', 'Redirect missing Location.');
  if (hop >= maxRedirects) throw new MediaError(502, 'REMOTE_FETCH_FAILED', 'Too many redirects.');
  return normalizeRemoteMediaUrl(new URL(loc, currentUrl).toString());
}

export async function fetchRemoteBytesSafe(rawUrl: string | URL, options: FetchRemoteBytesOptions = {}): Promise<FetchRemoteBytesResult> {
  const maxBytes = options.maxBytes ?? MAX_MEDIA_IMAGE_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECT_HOPS;
  let currentUrl = rawUrl instanceof URL ? rawUrl : normalizeRemoteMediaUrl(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertSafeRemoteHost(currentUrl, options.lookupFn);
    const res = await executeTimedHop(currentUrl, options);
    if (res.status >= 300 && res.status < 400) { currentUrl = await resolveRedirectUrl(res, hop, maxRedirects, currentUrl); continue; }
    const bytes = await readResponseWithCap(res, maxBytes);
    return { url: currentUrl.toString(), status: res.status, contentType: res.headers.get('content-type') ?? '', bytes };
  }
  throw new MediaError(502, 'REMOTE_FETCH_FAILED', 'Too many redirects.');
}

function extractExtendedDims(bytes: Buffer, sniffed: SniffedExtendedImage): ImageDimensions {
  if (sniffed.kind === 'native') return extractImageDimensions(bytes, sniffed.ext);
  return sniffed.embeddedPng ? extractImageDimensions(sniffed.embeddedPng, 'png') : { width: null, height: null };
}

function buildPreviewCandidate(
  url: string, source: ScannedIconSource, label: string, bytes: Buffer, sniffed: SniffedExtendedImage, isDirect = false,
): ScannedIconCandidate {
  const previewLimit = isDirect || sniffed.kind !== 'native' ? NON_NATIVE_PREVIEW_LIMIT : NATIVE_PREVIEW_LIMIT;
  const rawPreviewBytes = sniffed.embeddedPng ?? bytes;
  const rawPreviewMime = sniffed.embeddedPng ? 'image/png' : sniffed.mimeType;
  const dims = extractExtendedDims(bytes, sniffed);
  return {
    url, source, mimeType: sniffed.mimeType, bytes: bytes.byteLength, width: dims.width, height: dims.height,
    directImportable: sniffed.kind === 'native' || sniffed.embeddedPng !== null,
    previewDataUrl: rawPreviewBytes.byteLength <= previewLimit ? `data:${rawPreviewMime};base64,${rawPreviewBytes.toString('base64')}` : null,
    label,
  };
}

function deduplicateAndRankCandidates(raw: readonly DiscoveredIconCandidate[]): DiscoveredIconCandidate[] {
  const byUrl = new Map<string, DiscoveredIconCandidate>();
  const scoreOf = (c: DiscoveredIconCandidate) => SOURCE_PRIORITY[c.source] * 1000 + c.declaredSize;
  for (const item of raw) {
    const prev = byUrl.get(item.url);
    if (!prev || scoreOf(item) > scoreOf(prev)) byUrl.set(item.url, item);
  }
  return [...byUrl.values()].sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, MAX_SCAN_PROBES);
}

async function probeIconCandidate(candidate: DiscoveredIconCandidate, deps?: RemoteMediaFetcherDeps): Promise<ScannedIconCandidate | null> {
  try {
    const res = await fetchRemoteBytesSafe(candidate.url, { ...deps, maxBytes: MAX_MEDIA_IMAGE_BYTES, timeoutMs: ICON_PROBE_TIMEOUT_MS });
    if (res.status < 200 || res.status >= 300) return null;
    const sniffed = sniffExtendedImageType(res.bytes, res.contentType);
    return sniffed ? buildPreviewCandidate(res.url, candidate.source, candidate.label, res.bytes, sniffed) : null;
  } catch { return null; }
}

async function collectSiteCandidates(pageRes: FetchRemoteBytesResult, deps?: RemoteMediaFetcherDeps): Promise<DiscoveredIconCandidate[]> {
  const origin = new URL(pageRes.url).origin;
  const discovered: DiscoveredIconCandidate[] = [];
  if (pageRes.status >= 200 && pageRes.status < 300) {
    const html = pageRes.bytes.toString('utf8');
    discovered.push(...discoverHtmlIconCandidates(html, pageRes.url));
    const manifestUrl = extractManifestUrl(html, pageRes.url);
    if (manifestUrl) {
      const mRes = await fetchRemoteBytesSafe(manifestUrl, { ...deps, maxBytes: MAX_MANIFEST_BYTES, timeoutMs: ICON_PROBE_TIMEOUT_MS }).catch(() => null);
      if (mRes && mRes.status >= 200 && mRes.status < 300) discovered.push(...parseWebManifestIcons(mRes.bytes.toString('utf8'), mRes.url));
    }
  }
  discovered.push(
    { url: `${origin}/apple-touch-icon.png`, source: 'favicon-probe', label: 'apple-touch-icon.png', declaredSize: 180 },
    { url: `${origin}/favicon.ico`, source: 'favicon-probe', label: 'favicon.ico', declaredSize: 32 },
  );
  return deduplicateAndRankCandidates(discovered);
}

function compareScannedCandidates(a: ScannedIconCandidate, b: ScannedIconCandidate): number {
  const resDiff = Math.max(b.width ?? 0, b.height ?? 0) - Math.max(a.width ?? 0, a.height ?? 0);
  if (resDiff !== 0) return resDiff;
  if (a.directImportable !== b.directImportable) return a.directImportable ? -1 : 1;
  return SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source];
}

export async function scanRemoteMediaIcons(rawUrl: string, deps?: RemoteMediaFetcherDeps): Promise<ScanMediaIconsResult> {
  const pageRes = await fetchRemoteBytesSafe(normalizeRemoteMediaUrl(rawUrl), { ...deps, maxBytes: MAX_MEDIA_IMAGE_BYTES, timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
  const directSniffed = pageRes.status >= 200 && pageRes.status < 300 ? sniffExtendedImageType(pageRes.bytes, pageRes.contentType) : null;
  if (directSniffed) {
    return {
      normalizedUrl: pageRes.url, mode: 'direct-image',
      candidates: [buildPreviewCandidate(pageRes.url, 'direct', deriveLabelFromUrl(pageRes.url) ?? 'Direct image', pageRes.bytes, directSniffed, true)],
    };
  }
  const ranked = await collectSiteCandidates(pageRes, deps);
  const probed = (await Promise.all(ranked.map((item) => probeIconCandidate(item, deps)))).filter((c): c is ScannedIconCandidate => c !== null);
  probed.sort(compareScannedCandidates);
  if (probed.length === 0) throw new MediaError(404, 'NOT_FOUND', 'No valid icons or images were found at the target URL.');
  return { normalizedUrl: pageRes.url, mode: 'site-icons', candidates: probed };
}

function deriveLabelFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const segment = u.pathname.split('/').filter(Boolean).pop();
    const base = segment ? segment.replace(/\.[^.]+$/, '') : u.hostname;
    return base.replace(/[-_]+/g, ' ').trim().slice(0, 120) || u.hostname.slice(0, 120) || null;
  } catch {
    return null;
  }
}

export async function fetchRemoteMediaForImport(rawUrl: string, deps?: RemoteMediaFetcherDeps): Promise<FetchedRemoteMediaImport> {
  const res = await fetchRemoteBytesSafe(rawUrl, { ...deps, maxBytes: MAX_MEDIA_IMAGE_BYTES, timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
  if (res.status < 200 || res.status >= 300) throw new MediaError(502, 'REMOTE_FETCH_FAILED', `Remote server responded with HTTP ${res.status}.`);
  const sniffed = sniffExtendedImageType(res.bytes, res.contentType);
  if (!sniffed) throw new MediaError(400, 'UNSUPPORTED_MEDIA_TYPE', 'Remote URL did not return a valid image payload.');
  const suggestedLabel = deriveLabelFromUrl(res.url);
  if (sniffed.kind === 'native') return { kind: 'native-bytes', bytes: res.bytes, suggestedLabel };
  if (sniffed.embeddedPng) return { kind: 'native-bytes', bytes: sniffed.embeddedPng, suggestedLabel };
  return { kind: 'transcode', dataUrl: `data:${sniffed.mimeType};base64,${res.bytes.toString('base64')}`, mimeType: sniffed.mimeType, suggestedLabel };
}
