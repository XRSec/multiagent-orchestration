/**
 * Purpose: Cross-platform OS app-data state directory resolver for MBot daemon and broker persistence.
 * Context: Resolves default `stateDir` outside the repo workspace so SQLite, shims, and broker discovery survive updates.
 * Exports/Usage: Export ResolveDefaultStateDirOptions and resolveDefaultMbotStateDir.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:os, and node:path.
 */
import os from 'node:os';
import path from 'node:path';

export interface ResolveDefaultStateDirOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}

const APP_DIR_NAME = 'MBot';

export function resolveDefaultMbotStateDir(options?: ResolveDefaultStateDirOptions): string {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  const override = env.MBOT_STATE_DIR?.trim();
  if (override) {
    return pathImpl.resolve(override);
  }
  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Application Support', APP_DIR_NAME);
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.win32.join(homeDir, 'AppData', 'Roaming');
    return path.win32.join(appData, APP_DIR_NAME);
  }
  const xdg = env.XDG_DATA_HOME?.trim() || path.posix.join(homeDir, '.local', 'share');
  return path.posix.join(xdg, APP_DIR_NAME);
}
