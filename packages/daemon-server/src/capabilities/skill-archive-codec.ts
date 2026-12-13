/**
 * Purpose: Zero-dependency .skill ZIP archive codec (encode/decode) and progressive reference/*.md shard discovery.
 * Context: Uses Node built-in node:zlib with zip-slip, symlink, CRC32, and byte-budget guards for Claude-Desktop-compatible .skill bundles.
 * Exports/Usage: Export encodeSkillArchiveZip, exportSkillDirectoryToArchive, decodeSkillArchiveZip, extractSkillArchiveEntries, discoverSkillProgressiveShards.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly) with node:zlib, node:fs, and node:path.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const LFH_SIG = 0x04034b50;
const CDFH_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const UNIX_MASK = 0o170000;
const UNIX_SYMLINK = 0o120000;
const UNIX_DIR = 0o040000;
const UNIX_FILE = 0o100000;
const DEFAULT_MODE = 0o644;
const VER_MADE_UNIX = (3 << 8) | 20;
const VER_NEEDED = 20;
const MAX_EOCD_SEARCH = 65_557;
const IGNORED_NAMES = new Set(['.git', '.DS_Store', '.mbot-origin.json']);

export const DEFAULT_MAX_ARCHIVE_FILES = 500;
export const DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_COMPRESSED_BYTES = 20 * 1024 * 1024;

export interface SkillProgressiveShards {
  readonly referenceCount: number;
  readonly shardPaths: readonly string[];
  readonly hasScripts: boolean;
}
export interface SkillArchiveInputEntry {
  readonly path: string;
  readonly content: Buffer | string;
  readonly mode?: number;
}
export interface SkillArchiveFileEntry {
  readonly path: string;
  readonly content: Buffer;
  readonly mode: number;
  readonly uncompressedBytes: number;
  readonly crc32: number;
}
export interface EncodeSkillArchiveOptions {
  readonly rootDirName?: string;
  readonly compress?: boolean;
  readonly mtime?: Date;
}
export interface ExportSkillArchiveOptions extends EncodeSkillArchiveOptions {
  readonly wrapInRootDir?: boolean;
}
export interface DecodeSkillArchiveOptions {
  readonly maxFiles?: number;
  readonly maxUncompressedBytes?: number;
  readonly maxCompressedBytes?: number;
}
export interface DecodedSkillArchive {
  readonly entries: readonly SkillArchiveFileEntry[];
  readonly detectedRootName?: string;
  readonly totalUncompressedBytes: number;
  readonly skillMdContent: string;
  readonly skillMdBuffer: Buffer;
  readonly shards: SkillProgressiveShards;
}
export interface ExtractSkillArchiveResult extends DecodedSkillArchive {
  readonly targetDir: string;
  readonly extractedFiles: readonly string[];
}
interface ParsedCdEntry {
  readonly rawName: string;
  readonly method: number;
  readonly expectedCrc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly externalAttr: number;
  readonly localHeaderOffset: number;
  readonly gpFlag: number;
}
interface EncodedCdRecord {
  readonly nameBytes: Buffer;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly externalAttr: number;
  readonly localHeaderOffset: number;
  readonly dosTime: number;
  readonly dosDate: number;
}

export class SkillArchiveError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'SkillArchiveError';
    this.code = code;
    this.status = status;
  }
}

function computeCrc32(buf: Buffer): number {
  return zlib.crc32(buf) >>> 0;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  return {
    dosTime: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

function assertSafeArchiveEntryPath(rawName: string, allowTrailingSlash: boolean): { normalized: string; isDirectoryHint: boolean } {
  if (!rawName || rawName.includes('\0')) throw new SkillArchiveError('INVALID_ARCHIVE_PATH', `Unsafe archive path "${rawName}".`);
  if (rawName.includes('\\')) throw new SkillArchiveError('INVALID_ARCHIVE_PATH', `Backslash path traversal is rejected: "${rawName}".`);
  if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
    throw new SkillArchiveError('INVALID_ARCHIVE_PATH', `Absolute or drive-letter path is rejected: "${rawName}".`);
  }
  const isDirectoryHint = allowTrailingSlash && rawName.endsWith('/');
  const trimmed = isDirectoryHint ? rawName.slice(0, -1) : rawName;
  if (!trimmed) throw new SkillArchiveError('INVALID_ARCHIVE_PATH', `Empty archive entry path "${rawName}".`);
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new SkillArchiveError('INVALID_ARCHIVE_PATH', `Path traversal segment is rejected: "${rawName}".`);
  }
  return { normalized: segments.join('/'), isDirectoryHint };
}

function validateEncodeEntries(
  entries: readonly SkillArchiveInputEntry[],
  rootDirName?: string,
): Array<{ path: string; content: Buffer; mode: number }> {
  const cleanRoot = rootDirName ? assertSafeArchiveEntryPath(rootDirName, false).normalized : undefined;
  const seen = new Set<string>();
  const normalized: Array<{ path: string; content: Buffer; mode: number }> = [];
  for (const entry of entries) {
    const safe = assertSafeArchiveEntryPath(entry.path, false).normalized;
    const fullPath = cleanRoot && !safe.startsWith(`${cleanRoot}/`) ? `${cleanRoot}/${safe}` : safe;
    if (seen.has(fullPath)) throw new SkillArchiveError('DUPLICATE_ARCHIVE_ENTRY', `Duplicate archive entry "${fullPath}".`);
    seen.add(fullPath);
    const content = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    normalized.push({ path: fullPath, content, mode: (entry.mode ?? DEFAULT_MODE) & 0o777 });
  }
  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return normalized;
}

function buildLocalFileHeader(rec: EncodedCdRecord): Buffer {
  const h = Buffer.allocUnsafe(30 + rec.nameBytes.byteLength);
  h.writeUInt32LE(LFH_SIG, 0);
  h.writeUInt16LE(VER_NEEDED, 4);
  h.writeUInt16LE(UTF8_FLAG, 6);
  h.writeUInt16LE(rec.method, 8);
  h.writeUInt16LE(rec.dosTime, 10);
  h.writeUInt16LE(rec.dosDate, 12);
  h.writeUInt32LE(rec.crc32, 14);
  h.writeUInt32LE(rec.compressedSize, 18);
  h.writeUInt32LE(rec.uncompressedSize, 22);
  h.writeUInt16LE(rec.nameBytes.byteLength, 26);
  h.writeUInt16LE(0, 28);
  rec.nameBytes.copy(h, 30);
  return h;
}

function buildCentralDirHeader(rec: EncodedCdRecord): Buffer {
  const h = Buffer.allocUnsafe(46 + rec.nameBytes.byteLength);
  h.writeUInt32LE(CDFH_SIG, 0);
  h.writeUInt16LE(VER_MADE_UNIX, 4);
  h.writeUInt16LE(VER_NEEDED, 6);
  h.writeUInt16LE(UTF8_FLAG, 8);
  h.writeUInt16LE(rec.method, 10);
  h.writeUInt16LE(rec.dosTime, 12);
  h.writeUInt16LE(rec.dosDate, 14);
  h.writeUInt32LE(rec.crc32, 16);
  h.writeUInt32LE(rec.compressedSize, 20);
  h.writeUInt32LE(rec.uncompressedSize, 24);
  h.writeUInt16LE(rec.nameBytes.byteLength, 28);
  h.writeUInt16LE(0, 30);
  h.writeUInt16LE(0, 32);
  h.writeUInt16LE(0, 34);
  h.writeUInt16LE(0, 36);
  h.writeUInt32LE(rec.externalAttr, 38);
  h.writeUInt32LE(rec.localHeaderOffset, 42);
  rec.nameBytes.copy(h, 46);
  return h;
}

function buildEndOfCentralDir(entryCount: number, cdSize: number, cdOffset: number): Buffer {
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return eocd;
}

export function encodeSkillArchiveZip(entries: readonly SkillArchiveInputEntry[], options?: EncodeSkillArchiveOptions): Buffer {
  const prepared = validateEncodeEntries(entries, options?.rootDirName);
  const compress = options?.compress !== false;
  const { dosTime, dosDate } = toDosTimeDate(options?.mtime ?? new Date(0));
  const chunks: Buffer[] = [];
  const cdRecords: EncodedCdRecord[] = [];
  let offset = 0;
  for (const item of prepared) {
    const nameBytes = Buffer.from(item.path, 'utf8');
    const deflated = compress ? zlib.deflateRawSync(item.content) : undefined;
    const useDeflate = deflated !== undefined && deflated.byteLength < item.content.byteLength;
    const payload = useDeflate ? deflated : item.content;
    const rec: EncodedCdRecord = {
      nameBytes,
      method: useDeflate ? METHOD_DEFLATE : METHOD_STORED,
      crc32: computeCrc32(item.content),
      compressedSize: payload.byteLength,
      uncompressedSize: item.content.byteLength,
      externalAttr: ((UNIX_FILE | item.mode) << 16) >>> 0,
      localHeaderOffset: offset,
      dosTime,
      dosDate,
    };
    const lfh = buildLocalFileHeader(rec);
    chunks.push(lfh, payload);
    offset += lfh.byteLength + payload.byteLength;
    cdRecords.push(rec);
  }
  const cdOffset = offset;
  let cdSize = 0;
  for (const rec of cdRecords) {
    const cdfh = buildCentralDirHeader(rec);
    chunks.push(cdfh);
    cdSize += cdfh.byteLength;
  }
  chunks.push(buildEndOfCentralDir(cdRecords.length, cdSize, cdOffset));
  return Buffer.concat(chunks);
}

function collectSkillFilesForExport(rootDir: string, currentDir: string, out: SkillArchiveInputEntry[]): void {
  const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
  dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of dirEntries) {
    if (entry.name.endsWith('.lock') || IGNORED_NAMES.has(entry.name)) continue;
    const absPath = path.join(currentDir, entry.name);
    const lstat = fs.lstatSync(absPath);
    if (lstat.isSymbolicLink()) throw new SkillArchiveError('SYMLINK_REJECTED', `Refusing to archive symlink "${entry.name}".`);
    if (lstat.isDirectory()) collectSkillFilesForExport(rootDir, absPath, out);
    else if (lstat.isFile()) {
      out.push({ path: path.relative(rootDir, absPath).split(path.sep).join('/'), content: fs.readFileSync(absPath), mode: lstat.mode & 0o777 });
    }
  }
}

export function exportSkillDirectoryToArchive(skillDir: string, options?: ExportSkillArchiveOptions): Buffer {
  const resolved = path.resolve(skillDir);
  if (!fs.existsSync(path.join(resolved, 'SKILL.md'))) {
    throw new SkillArchiveError('MISSING_SKILL_MD', `Skill directory "${resolved}" is missing SKILL.md.`, 404);
  }
  const entries: SkillArchiveInputEntry[] = [];
  collectSkillFilesForExport(resolved, resolved, entries);
  const rootDirName = options?.wrapInRootDir === false ? undefined : (options?.rootDirName ?? path.basename(resolved));
  return encodeSkillArchiveZip(entries, { rootDirName, compress: options?.compress, mtime: options?.mtime });
}

function locateEocd(buf: Buffer): { totalEntries: number; cdSize: number; cdOffset: number } {
  if (buf.byteLength < 22) throw new SkillArchiveError('INVALID_ZIP', 'Archive is smaller than minimum ZIP size.');
  const minOffset = Math.max(0, buf.byteLength - MAX_EOCD_SEARCH);
  for (let pos = buf.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) !== EOCD_SIG) continue;
    if (pos + 22 + buf.readUInt16LE(pos + 20) !== buf.byteLength) continue;
    const totalEntries = buf.readUInt16LE(pos + 10);
    const cdSize = buf.readUInt32LE(pos + 12);
    const cdOffset = buf.readUInt32LE(pos + 16);
    if (buf.readUInt16LE(pos + 4) !== 0 || buf.readUInt16LE(pos + 6) !== 0 || buf.readUInt16LE(pos + 8) !== totalEntries) {
      throw new SkillArchiveError('UNSUPPORTED_ZIP', 'Multi-disk ZIP archives are not supported.');
    }
    if (cdOffset + cdSize > pos) throw new SkillArchiveError('INVALID_ZIP', 'ZIP central directory extends past EOCD.');
    return { totalEntries, cdSize, cdOffset };
  }
  throw new SkillArchiveError('INVALID_ZIP', 'ZIP end-of-central-directory signature not found.');
}

function readCentralDirectory(buf: Buffer, totalEntries: number, cdOffset: number, cdEnd: number): ParsedCdEntry[] {
  const entries: ParsedCdEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== CDFH_SIG) throw new SkillArchiveError('INVALID_ZIP', 'Corrupt ZIP central directory header.');
    const nameLen = buf.readUInt16LE(pos + 28);
    const tailLen = buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd + tailLen > cdEnd) throw new SkillArchiveError('INVALID_ZIP', 'ZIP central directory entry truncated.');
    entries.push({
      gpFlag: buf.readUInt16LE(pos + 8),
      method: buf.readUInt16LE(pos + 10),
      expectedCrc32: buf.readUInt32LE(pos + 16),
      compressedSize: buf.readUInt32LE(pos + 20),
      uncompressedSize: buf.readUInt32LE(pos + 24),
      externalAttr: buf.readUInt32LE(pos + 38),
      localHeaderOffset: buf.readUInt32LE(pos + 42),
      rawName: buf.subarray(pos + 46, nameEnd).toString('utf8'),
    });
    pos = nameEnd + tailLen;
  }
  return entries;
}

function inflateEntryPayload(buf: Buffer, cd: ParsedCdEntry, remainingBudget: number): Buffer {
  if ((cd.gpFlag & ENCRYPTED_FLAG) !== 0) throw new SkillArchiveError('UNSUPPORTED_ZIP', `Encrypted archive entry "${cd.rawName}" is not supported.`);
  if (cd.localHeaderOffset + 30 > buf.byteLength || buf.readUInt32LE(cd.localHeaderOffset) !== LFH_SIG) {
    throw new SkillArchiveError('INVALID_ZIP', `Invalid local file header for "${cd.rawName}".`);
  }
  const dataStart = cd.localHeaderOffset + 30 + buf.readUInt16LE(cd.localHeaderOffset + 26) + buf.readUInt16LE(cd.localHeaderOffset + 28);
  const dataEnd = dataStart + cd.compressedSize;
  if (dataEnd > buf.byteLength) throw new SkillArchiveError('INVALID_ZIP', `Compressed data out of bounds for "${cd.rawName}".`);
  const compressed = buf.subarray(dataStart, dataEnd);
  let out: Buffer;
  if (cd.method === METHOD_STORED) {
    if (cd.compressedSize !== cd.uncompressedSize) throw new SkillArchiveError('INVALID_ZIP', `Stored size mismatch for "${cd.rawName}".`);
    out = Buffer.from(compressed);
  } else if (cd.method === METHOD_DEFLATE) {
    try { out = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, remainingBudget) }); } catch {
      throw new SkillArchiveError('ARCHIVE_TOO_LARGE', `Decompression exceeded byte budget on "${cd.rawName}".`, 413);
    }
    if (out.byteLength > remainingBudget) throw new SkillArchiveError('ARCHIVE_TOO_LARGE', `Decompression exceeded byte budget on "${cd.rawName}".`, 413);
  } else {
    throw new SkillArchiveError('UNSUPPORTED_ZIP', `Unsupported compression method ${cd.method} on "${cd.rawName}".`);
  }
  if (out.byteLength !== cd.uncompressedSize) throw new SkillArchiveError('INVALID_ZIP', `Uncompressed size mismatch on "${cd.rawName}".`);
  if (computeCrc32(out) !== cd.expectedCrc32) throw new SkillArchiveError('CRC_MISMATCH', `CRC32 check failed for "${cd.rawName}".`);
  return out;
}

function shouldIgnoreNormalizedPath(normPath: string): boolean {
  if (normPath === '__MACOSX' || normPath.startsWith('__MACOSX/')) return true;
  const base = path.posix.basename(normPath);
  return base === '.DS_Store' || base.endsWith('.lock');
}

function normalizeSkillArchiveRoot(files: SkillArchiveFileEntry[]): { entries: SkillArchiveFileEntry[]; detectedRootName?: string } {
  const active = files.filter((f) => !shouldIgnoreNormalizedPath(f.path));
  if (active.some((f) => f.path === 'SKILL.md')) return { entries: active };
  const topSegments = new Set(active.map((f) => f.path.split('/')[0]));
  if (topSegments.size === 1) {
    const [rootName] = [...topSegments];
    if (active.some((f) => f.path === `${rootName}/SKILL.md`)) {
      const prefix = `${rootName}/`;
      return { entries: active.map((f) => ({ ...f, path: f.path.slice(prefix.length) })), detectedRootName: rootName };
    }
  }
  throw new SkillArchiveError('MISSING_SKILL_MD', 'Skill archive must contain a root SKILL.md or a single top-level <skill>/SKILL.md directory.');
}

function decodeAndValidateEntries(
  buf: Buffer,
  cdEntries: readonly ParsedCdEntry[],
  maxFiles: number,
  maxUncompressedBytes: number,
): { files: SkillArchiveFileEntry[]; totalUncompressedBytes: number } {
  const files: SkillArchiveFileEntry[] = [];
  const seenPaths = new Set<string>();
  let totalUncompressedBytes = 0;
  for (const cd of cdEntries) {
    const unixType = (cd.externalAttr >>> 16) & UNIX_MASK;
    if (unixType === UNIX_SYMLINK) throw new SkillArchiveError('SYMLINK_REJECTED', `Archive symlink entry "${cd.rawName}" is rejected.`);
    const { normalized, isDirectoryHint } = assertSafeArchiveEntryPath(cd.rawName, true);
    if (isDirectoryHint || unixType === UNIX_DIR) continue;
    if (files.length >= maxFiles) throw new SkillArchiveError('TOO_MANY_FILES', `Archive exceeds max file count (${maxFiles}).`, 413);
    const remainingBudget = maxUncompressedBytes - totalUncompressedBytes;
    if (cd.uncompressedSize > remainingBudget) {
      throw new SkillArchiveError('ARCHIVE_TOO_LARGE', `Archive exceeds max uncompressed size (${maxUncompressedBytes} bytes).`, 413);
    }
    if (seenPaths.has(normalized)) throw new SkillArchiveError('DUPLICATE_ARCHIVE_ENTRY', `Duplicate archive entry "${normalized}".`);
    seenPaths.add(normalized);
    const content = inflateEntryPayload(buf, cd, remainingBudget);
    totalUncompressedBytes += content.byteLength;
    const rawMode = (cd.externalAttr >>> 16) & 0o777;
    files.push({
      path: normalized, content, mode: rawMode !== 0 ? rawMode : DEFAULT_MODE,
      uncompressedBytes: content.byteLength, crc32: cd.expectedCrc32,
    });
  }
  return { files, totalUncompressedBytes };
}

export function discoverShardsFromArchivePaths(paths: readonly string[]): SkillProgressiveShards {
  const shardPaths: string[] = [];
  let hasScripts = false;
  for (const relPath of paths) {
    const posix = relPath.split(path.sep).join('/');
    if ((posix.startsWith('reference/') || posix.startsWith('shards/')) && posix.endsWith('.md')) shardPaths.push(posix);
    else if (posix.startsWith('scripts/') && posix.length > 'scripts/'.length) hasScripts = true;
  }
  shardPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { referenceCount: shardPaths.length, shardPaths, hasScripts };
}

function collectMarkdownRelPaths(rootDir: string, currentDir: string, out: string[]): void {
  if (!fs.existsSync(currentDir)) return;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name) || entry.name.endsWith('.lock') || entry.isSymbolicLink()) continue;
    const absPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) collectMarkdownRelPaths(rootDir, absPath, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(path.relative(rootDir, absPath).split(path.sep).join('/'));
  }
}

function directoryHasAnyFile(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (IGNORED_NAMES.has(entry.name) || entry.name.endsWith('.lock') || entry.isSymbolicLink()) continue;
      const absPath = path.join(dirPath, entry.name);
      if (entry.isFile() || (entry.isDirectory() && directoryHasAnyFile(absPath))) return true;
    }
  } catch { return false; }
  return false;
}

export function discoverSkillProgressiveShards(skillDir: string): SkillProgressiveShards {
  const resolved = path.resolve(skillDir);
  const shardPaths: string[] = [];
  collectMarkdownRelPaths(resolved, path.join(resolved, 'reference'), shardPaths);
  collectMarkdownRelPaths(resolved, path.join(resolved, 'shards'), shardPaths);
  shardPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { referenceCount: shardPaths.length, shardPaths, hasScripts: directoryHasAnyFile(path.join(resolved, 'scripts')) };
}

export function decodeSkillArchiveZip(archiveBuffer: Buffer, options?: DecodeSkillArchiveOptions): DecodedSkillArchive {
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_ARCHIVE_FILES;
  const maxUncompressedBytes = options?.maxUncompressedBytes ?? DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES;
  const maxCompressedBytes = options?.maxCompressedBytes ?? DEFAULT_MAX_ARCHIVE_COMPRESSED_BYTES;
  if (!Buffer.isBuffer(archiveBuffer) || archiveBuffer.byteLength === 0) throw new SkillArchiveError('INVALID_ZIP', 'Archive buffer must be non-empty.');
  if (archiveBuffer.byteLength > maxCompressedBytes) {
    throw new SkillArchiveError('ARCHIVE_TOO_LARGE', `Archive exceeds max compressed size (${maxCompressedBytes} bytes).`, 413);
  }
  const eocd = locateEocd(archiveBuffer);
  if (eocd.totalEntries > maxFiles * 2 + 64) throw new SkillArchiveError('TOO_MANY_FILES', 'Archive central directory entry count exceeds limit.', 413);
  const cdEntries = readCentralDirectory(archiveBuffer, eocd.totalEntries, eocd.cdOffset, eocd.cdOffset + eocd.cdSize);
  const { files, totalUncompressedBytes } = decodeAndValidateEntries(archiveBuffer, cdEntries, maxFiles, maxUncompressedBytes);
  const { entries, detectedRootName } = normalizeSkillArchiveRoot(files);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const skillMdEntry = entries.find((e) => e.path === 'SKILL.md');
  if (!skillMdEntry) throw new SkillArchiveError('MISSING_SKILL_MD', 'Normalized archive is missing SKILL.md.');
  return {
    entries,
    ...(detectedRootName ? { detectedRootName } : {}),
    totalUncompressedBytes,
    skillMdContent: skillMdEntry.content.toString('utf8'),
    skillMdBuffer: skillMdEntry.content,
    shards: discoverShardsFromArchivePaths(entries.map((e) => e.path)),
  };
}

export function writeDecodedSkillArchive(decoded: DecodedSkillArchive, targetDir: string): ExtractSkillArchiveResult {
  const resolvedTarget = path.resolve(targetDir);
  fs.mkdirSync(resolvedTarget, { recursive: true });
  const extractedFiles: string[] = [];
  for (const entry of decoded.entries) {
    const dest = path.resolve(resolvedTarget, entry.path);
    const rel = path.relative(resolvedTarget, dest);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new SkillArchiveError('INVALID_ARCHIVE_PATH', `Resolved path escapes target directory: "${entry.path}".`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.content);
    fs.chmodSync(dest, entry.mode & 0o777);
    extractedFiles.push(entry.path);
  }
  return { ...decoded, targetDir: resolvedTarget, extractedFiles };
}

export function extractSkillArchiveEntries(
  archiveBuffer: Buffer,
  targetDir: string,
  options?: DecodeSkillArchiveOptions,
): ExtractSkillArchiveResult {
  return writeDecodedSkillArchive(decodeSkillArchiveZip(archiveBuffer, options), targetDir);
}
