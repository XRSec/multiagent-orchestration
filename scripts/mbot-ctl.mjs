#!/usr/bin/env node
/**
 * Purpose: Cross-platform developer lifecycle CLI to inspect, cleanly stop, and restart MBot App, Daemon, Broker, and Harness child processes.
 * Context: Provides `npm run kill`, `npm run restart:daemon`, `npm run restart:desktop`, and `npm run status` without touching Aura, Castor, or unrelated CLI sessions.
 * Usage: node scripts/mbot-ctl.mjs {status|kill|restart-daemon|restart-desktop} [--backend] [--force]
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_PORT = 4310;
const STALE_BROKER_FILES = ['broker.sock', 'broker.json', 'broker.lock'];

function resolveStateDir() {
  const override = process.env.MBOT_STATE_DIR?.trim();
  if (override) return path.resolve(override);
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'MBot');
  if (process.platform === 'win32') return path.join(process.env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming'), 'MBot');
  return path.join(process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share'), 'MBot');
}

function parsePort(raw) {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n >= 1024 && n <= 65_535 ? n : undefined;
}

function readJsonPort(filePath, pick) {
  try {
    return parsePort(pick(JSON.parse(fs.readFileSync(filePath, 'utf8'))));
  } catch {
    return undefined;
  }
}

function resolveListenPort(stateDir) {
  return (
    parsePort(process.env.MBOT_DAEMON_PORT) ??
    readJsonPort(path.join(stateDir, 'settings.json'), (j) => j?.remoteAccess?.listenPort) ??
    readJsonPort(path.join(stateDir, 'desktop-config.json'), (j) => j?.daemonPort) ??
    DEFAULT_PORT
  );
}

function listProcesses() {
  if (process.platform === 'win32') {
    const psCmd = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { encoding: 'utf8' }).trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .map((p) => ({ pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), cmd: String(p.CommandLine || '') }))
      .filter((p) => Number.isInteger(p.pid) && p.pid > 0);
  }
  const raw = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  const out = [];
  for (const line of raw.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\s\S]+)$/);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] });
  }
  return out;
}

function collectAncestorPids(startPid, procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const ancestors = new Set([startPid]);
  let cur = startPid;
  for (let i = 0; i < 32; i += 1) {
    const rec = byPid.get(cur);
    if (!rec || rec.ppid <= 1 || ancestors.has(rec.ppid)) break;
    ancestors.add(rec.ppid);
    cur = rec.ppid;
  }
  return ancestors;
}

function matchesDirectTarget(cmd, stateDir, scope) {
  if (cmd.includes('mbot-ctl.mjs')) return false;
  const normCmd = cmd.replaceAll('\\', '/');
  const normState = stateDir.replaceAll('\\', '/');
  const normRepo = REPO_ROOT.replaceAll('\\', '/');
  const isBackend =
    normCmd.includes(normState) ||
    normCmd.includes(`${normRepo}/packages/daemon-server/src/cli.ts`) ||
    normCmd.includes(`${normRepo}/packages/agent-bridge/src/broker/cli.ts`);
  if (isBackend) return true;
  if (scope === 'backend') return false;
  return (
    normCmd.includes('target/debug/mbot-desktop') ||
    normCmd.includes('target/release/mbot-desktop') ||
    normCmd.includes('MBot.app/Contents/MacOS/') ||
    normCmd.includes(`${normRepo}/packages/desktop/`) ||
    normCmd.includes(`${normRepo}/packages/web-ui/`)
  );
}

function findTargetProcesses(stateDir, scope) {
  const procs = listProcesses();
  const excluded = collectAncestorPids(process.pid, procs);
  const matched = new Set();
  for (const p of procs) {
    if (!excluded.has(p.pid) && matchesDirectTarget(p.cmd, stateDir, scope)) {
      matched.add(p.pid);
    }
  }
  let added = true;
  while (added) {
    added = false;
    for (const p of procs) {
      if (!excluded.has(p.pid) && !matched.has(p.pid) && matched.has(p.ppid)) {
        matched.add(p.pid);
        added = true;
      }
    }
  }
  return procs.filter((p) => matched.has(p.pid));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sendSignalSafe(pid, signal) {
  try {
    if (process.platform === 'win32' && signal === 'SIGKILL') {
      execFileSync('taskkill', ['/F', '/PID', String(pid)], { stdio: 'ignore' });
      return;
    }
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanupStaleBrokerFiles(stateDir) {
  const cleaned = [];
  for (const name of STALE_BROKER_FILES) {
    const filePath = path.join(stateDir, name);
    try {
      fs.unlinkSync(filePath);
      cleaned.push(name);
    } catch {
      // File absent.
    }
  }
  return cleaned;
}

async function stopTargets(stateDir, scope) {
  const targets = findTargetProcesses(stateDir, scope);
  if (targets.length === 0) {
    const cleaned = cleanupStaleBrokerFiles(stateDir);
    console.log(`[mbot-ctl] No running MBot (${scope}) processes found.${cleaned.length ? ` Cleaned: ${cleaned.join(', ')}` : ''}`);
    return;
  }
  console.log(`[mbot-ctl] Stopping ${targets.length} MBot (${scope}) process(es): ${targets.map((t) => t.pid).join(', ')}`);
  for (const t of targets) sendSignalSafe(t.pid, 'SIGTERM');

  const deadline = Date.now() + 2500;
  let remaining = targets.filter((t) => isPidAlive(t.pid));
  while (remaining.length > 0 && Date.now() < deadline) {
    await sleep(150);
    remaining = remaining.filter((t) => isPidAlive(t.pid));
  }
  if (remaining.length > 0) {
    console.log(`[mbot-ctl] Force killing ${remaining.length} straggler(s): ${remaining.map((t) => t.pid).join(', ')}`);
    for (const t of remaining) sendSignalSafe(t.pid, 'SIGKILL');
    await sleep(250);
  }
  const cleaned = cleanupStaleBrokerFiles(stateDir);
  if (cleaned.length > 0) console.log(`[mbot-ctl] Cleaned stale broker files: ${cleaned.join(', ')}`);
}

function probeHealth(port) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/health', headers: { Host: `127.0.0.1:${port}` }, timeout: 2500 },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve(res.statusCode === 200 && parsed?.ok ? parsed.data : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

function labelProcess(cmd) {
  const norm = cmd.replaceAll('\\', '/');
  if (norm.includes('packages/daemon-server/src/cli.ts')) return 'daemon';
  if (norm.includes('packages/agent-bridge/src/broker/cli.ts')) return 'broker';
  if (norm.includes('mbot-desktop') || norm.includes('MBot.app/Contents/MacOS/')) return 'desktop';
  if (norm.includes('packages/web-ui/') && norm.includes('vite')) return 'vite';
  if (norm.includes('packages/desktop/') && norm.includes('tauri')) return 'tauri';
  if (/\bagy\b/.test(norm)) return 'harness:agy';
  if (/\bclaude\b/.test(norm)) return 'harness:claude';
  return 'child';
}

function formatBusyCounts(health) {
  const parts = [
    health?.runningTurns !== undefined ? `runningTurns=${health.runningTurns}` : null,
    health?.activeManagedRuns !== undefined ? `activeManagedRuns=${health.activeManagedRuns}` : null,
    health?.activeDispatchJobs !== undefined ? `activeDispatchJobs=${health.activeDispatchJobs}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? `, ${parts.join(', ')}` : '';
}

export function evaluateActiveWorkGuard(health, options = {}) {
  const force = Boolean(options.force);
  const runningTurns = Number(health?.runningTurns ?? 0) || 0;
  const activeManagedRuns = Number(health?.activeManagedRuns ?? 0) || 0;
  const activeDispatchJobs = Number(health?.activeDispatchJobs ?? 0) || 0;
  const busy = runningTurns > 0 || activeManagedRuns > 0 || activeDispatchJobs > 0;
  const counts = { runningTurns, activeManagedRuns, activeDispatchJobs };
  if (!busy) return { allowed: true, busy: false, forced: false, counts, message: null };
  const summary = `runningTurns=${runningTurns}, activeManagedRuns=${activeManagedRuns}, activeDispatchJobs=${activeDispatchJobs}`;
  if (force) {
    return {
      allowed: true,
      busy: true,
      forced: true,
      counts,
      message: `[mbot-ctl] WARNING: --force set; proceeding despite active work (${summary}).`,
    };
  }
  return {
    allowed: false,
    busy: true,
    forced: false,
    counts,
    message: `[mbot-ctl] Refusing stop/restart while active work is in flight (${summary}). Pass --force to override.`,
  };
}

export async function checkActiveWorkBeforeStop(port, options = {}) {
  const probe = options.probe ?? probeHealth;
  const health = await probe(port);
  const decision = evaluateActiveWorkGuard(health, { force: options.force });
  if (decision.message) {
    (decision.allowed ? console.warn : console.error)(decision.message);
  }
  return decision;
}

async function cmdStatus(stateDir, port) {
  const targets = findTargetProcesses(stateDir, 'all');
  const health = await probeHealth(port);
  console.log(`[mbot-ctl] stateDir: ${stateDir}`);
  console.log(`[mbot-ctl] configured port: ${port}`);
  console.log(`[mbot-ctl] processes (${targets.length}):`);
  for (const t of targets) {
    const label = labelProcess(t.cmd);
    const tail = t.cmd.length > 140 ? `...${t.cmd.slice(-137)}` : t.cmd;
    console.log(`  - [${label}] pid=${t.pid} ppid=${t.ppid} ${tail}`);
  }
  if (health) {
    console.log(`[mbot-ctl] health: OK (daemonPid=${health.daemonPid}, brokerPid=${health.broker?.pid ?? 'none'}, bind=${health.bindHost}:${health.listenPort}, activeSessions=${health.activeSessions}${formatBusyCounts(health)})`);
  } else {
    console.log(`[mbot-ctl] health: OFFLINE on 127.0.0.1:${port}`);
  }
}

async function cmdKill(stateDir, port, options = {}) {
  const guard = await checkActiveWorkBeforeStop(port, options);
  if (!guard.allowed) {
    process.exitCode = 1;
    return false;
  }
  const stopFn = options.stopTargets ?? stopTargets;
  await stopFn(stateDir, options.backendOnly ? 'backend' : 'all');
  return true;
}

async function cmdRestartDaemon(stateDir, port, options = {}) {
  const guard = await checkActiveWorkBeforeStop(port, options);
  if (!guard.allowed) {
    process.exitCode = 1;
    return false;
  }
  const stopFn = options.stopTargets ?? stopTargets;
  await stopFn(stateDir, 'backend');
  if (options.dryRunLaunch) return true;
  const logDir = path.join(stateDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFd = fs.openSync(path.join(logDir, 'daemon.log'), 'a');

  const broker = spawn(
    process.execPath,
    [path.join(REPO_ROOT, 'packages/agent-bridge/src/broker/cli.ts'), '--state-dir', stateDir],
    { cwd: REPO_ROOT, detached: true, stdio: ['ignore', logFd, logFd] },
  );
  broker.unref();

  for (let i = 0; i < 20; i += 1) {
    if (fs.existsSync(path.join(stateDir, 'broker.json'))) break;
    await sleep(150);
  }

  const daemon = spawn(
    process.execPath,
    [path.join(REPO_ROOT, 'packages/daemon-server/src/cli.ts'), '--state-dir', stateDir, '--workspace', REPO_ROOT, '--port', String(port)],
    { cwd: REPO_ROOT, detached: true, stdio: ['ignore', logFd, logFd] },
  );
  daemon.unref();
  fs.closeSync(logFd);

  for (let i = 0; i < 40; i += 1) {
    const health = await probeHealth(port);
    if (health) {
      console.log(`[mbot-ctl] Daemon ready: http://${health.bindHost}:${health.listenPort} (daemonPid=${health.daemonPid}, brokerPid=${health.broker?.pid ?? 'none'}, stateDir=${health.stateDir})`);
      return true;
    }
    await sleep(250);
  }
  console.error(`[mbot-ctl] Daemon failed to become healthy on port ${port}; check ${path.join(logDir, 'daemon.log')}`);
  process.exit(1);
}

async function cmdRestartDesktop(stateDir, port, options = {}) {
  const guard = await checkActiveWorkBeforeStop(port, options);
  if (!guard.allowed) {
    process.exitCode = 1;
    return false;
  }
  const stopFn = options.stopTargets ?? stopTargets;
  await stopFn(stateDir, 'all');
  if (options.dryRunLaunch) return true;
  console.log('[mbot-ctl] Launching npm run dev:desktop ...');
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const child = spawn(npmBin, ['run', 'dev:desktop'], { cwd: REPO_ROOT, stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
  return true;
}

export async function runCtlCommand(args = process.argv.slice(2), overrides = {}) {
  const cmd = args.find((a) => !a.startsWith('-')) ?? 'status';
  const backendOnly = args.includes('--backend');
  const force = args.includes('--force');
  const stateDir = overrides.stateDir ?? resolveStateDir();
  const port = overrides.port ?? resolveListenPort(stateDir);
  const guardOpts = { force, backendOnly, ...overrides };

  if (cmd === 'status') return cmdStatus(stateDir, port);
  if (cmd === 'kill') return cmdKill(stateDir, port, guardOpts);
  if (cmd === 'restart-daemon') return cmdRestartDaemon(stateDir, port, guardOpts);
  if (cmd === 'restart-desktop') return cmdRestartDesktop(stateDir, port, guardOpts);

  console.error('Usage: node scripts/mbot-ctl.mjs {status|kill|restart-daemon|restart-desktop} [--backend] [--force]');
  process.exitCode = 2;
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runCtlCommand();
}
