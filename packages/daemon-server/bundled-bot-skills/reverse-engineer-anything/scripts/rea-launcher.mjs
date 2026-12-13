#!/usr/bin/env node
/**
 * Purpose: Portable cross-platform REA CLI/MCP launcher resolving local rea binary before falling back to npx.
 * Context: Used by bundled reverse-engineer-anything skill scripts and REA partner MCP stdio registration.
 * Exports/Usage: Exports resolveReaCommand and launchRea; CLI usage `node rea-launcher.mjs [mcp|<subcommand> ...]`.
 * Prerequisites: Node >= 22.18.0 ESM with node:fs, node:os, node:path, node:child_process.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

function isExistingFile(filePath, platform) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateNamesForPlatform(platform) {
  return platform === 'win32' ? ['rea.cmd', 'rea.exe', 'rea.bat', 'rea'] : ['rea'];
}

function findInPath(pathEnv, platform, fileExists) {
  if (!pathEnv) return undefined;
  const names = candidateNamesForPlatform(platform);
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      if (fileExists(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

function globalBinCandidates(homeDir, platform) {
  return [
    path.join(homeDir, 'Library', 'pnpm', 'bin', 'rea'),
    path.join(homeDir, '.local', 'share', 'pnpm', 'rea'),
    path.join(homeDir, '.npm-global', 'bin', 'rea'),
    path.join(homeDir, 'AppData', 'Local', 'pnpm', 'rea.cmd'),
    ...(platform === 'win32' ? [path.join(homeDir, 'AppData', 'Roaming', 'npm', 'rea.cmd')] : []),
  ];
}

export function resolveReaCommand(args = [], options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const fileExists = options.fileExists ?? isExistingFile;
  const envOverride = env.REA_BIN?.trim();
  if (envOverride && fileExists(envOverride, platform)) {
    return { command: envOverride, args: [...args], source: 'env' };
  }
  const pathHit = findInPath(env.PATH ?? env.Path ?? '', platform, fileExists);
  if (pathHit) {
    return { command: pathHit, args: [...args], source: 'path' };
  }
  for (const candidate of globalBinCandidates(homeDir, platform)) {
    if (fileExists(candidate, platform)) {
      return { command: candidate, args: [...args], source: 'homedir' };
    }
  }
  const npxBin = platform === 'win32' ? 'npx.cmd' : 'npx';
  return { command: npxBin, args: ['-y', 'rea-agents@latest', ...args], source: 'npx' };
}

export function launchRea(args = process.argv.slice(2), options = {}) {
  const resolved = resolveReaCommand(args, options);
  const needsShell = (options.platform ?? process.platform) === 'win32' && /\.(cmd|bat)$/i.test(resolved.command);
  const child = spawn(resolved.command, resolved.args, {
    stdio: 'inherit',
    env: options.env ?? process.env,
    shell: needsShell,
  });
  child.on('error', (err) => {
    process.stderr.write(`Failed to launch REA (${resolved.command}): ${err.message}\n`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
  return child;
}

function isCliEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  launchRea(process.argv.slice(2));
}
