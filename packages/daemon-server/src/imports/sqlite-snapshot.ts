/**
 * Purpose: Lock-free SQLite snapshot reader and non-invasive presence lock probe for session imports.
 * Context: Prevents SQLITE_BUSY or lock contention against live Antigravity desktop/CLI processes.
 * Exports/Usage: Export hasExternalPresenceLock and withReadOnlySqliteSnapshot from './sqlite-snapshot.ts'.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and fs.constants.COPYFILE_FICLONE.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const FICLONE_FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

function copyFileCloneOrPlain(srcPath: string, dstPath: string): void {
  try {
    fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_FICLONE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && FICLONE_FALLBACK_CODES.has(code)) {
      fs.copyFileSync(srcPath, dstPath);
      return;
    }
    throw err;
  }
}

function copySqliteSidecars(dbPath: string, tmpDir: string): string {
  const baseName = path.basename(dbPath);
  const dstDb = path.join(tmpDir, baseName);
  copyFileCloneOrPlain(dbPath, dstDb);
  for (const suffix of ['-wal', '-shm']) {
    const srcSidecar = `${dbPath}${suffix}`;
    try {
      copyFileCloneOrPlain(srcSidecar, `${dstDb}${suffix}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }
  return dstDb;
}

export function hasExternalPresenceLock(rootDir: string, externalId: string): boolean {
  if (!externalId) return false;
  const presenceDir = path.join(rootDir, 'presence');
  const lockPath = path.join(presenceDir, `${externalId}.lock`);
  return fs.existsSync(lockPath);
}

export function withReadOnlySqliteSnapshot<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T,
): T | undefined {
  if (!fs.existsSync(dbPath)) {
    return undefined;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-sqlite-snap-'));
  let db: DatabaseSync | undefined;
  try {
    const snapshotDbPath = copySqliteSidecars(dbPath, tmpDir);
    db = new DatabaseSync(snapshotDbPath, { readOnly: true });
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures during cleanup.
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
