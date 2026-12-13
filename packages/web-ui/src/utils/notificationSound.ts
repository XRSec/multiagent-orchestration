/**
 * Purpose: Desktop-only event-differentiated in-app notification chime synthesizer and native IPC sound fallback.
 * Context: Used exclusively inside Tauri Desktop when native system notifications cannot be delivered; Web stays silent.
 * Exports/Usage: Export NotificationSoundTone, NOTIFICATION_AUDIO_IDLE_SUSPEND_MS, resolveNotificationSoundTone, playWebAudioNotificationTone, playInAppNotificationSound, and disposeNotificationAudioContext.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./desktopBridge.ts, ../types/index.ts.
 */
import type { NotificationKind } from '../types/index.ts';
import { isTauriDesktopRuntime, playDesktopNotificationSound, type DesktopWindowLike } from './desktopBridge.ts';

export type NotificationSoundTone = 'done' | 'confirm' | 'error';

export interface NotificationAudioParamLike {
  setValueAtTime(value: number, startTime: number): void;
  exponentialRampToValueAtTime(value: number, endTime: number): void;
}

export interface NotificationOscillatorNodeLike {
  type?: string;
  frequency: { setValueAtTime(value: number, startTime: number): void };
  connect(destination: unknown): unknown;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface NotificationGainNodeLike {
  gain: NotificationAudioParamLike;
  connect(destination: unknown): unknown;
}

export interface NotificationAudioContextLike {
  readonly currentTime: number;
  readonly state?: string;
  readonly destination: unknown;
  resume?: () => Promise<void>;
  suspend?: () => Promise<void>;
  close?: () => Promise<void>;
  createOscillator(): NotificationOscillatorNodeLike;
  createGain(): NotificationGainNodeLike;
}

export type NotificationAudioContextCtor = new () => NotificationAudioContextLike;

export interface NotificationSoundWindowLike extends DesktopWindowLike {
  AudioContext?: NotificationAudioContextCtor | null;
  webkitAudioContext?: NotificationAudioContextCtor | null;
}

export interface NotificationAudioPlaybackOptions {
  idleSuspendMs?: number;
  scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export type NotificationAudioDisposeTarget = NotificationSoundWindowLike | NotificationAudioContextCtor | NotificationAudioContextLike;

export const NOTIFICATION_AUDIO_IDLE_SUSPEND_MS = 30_000;

interface ToneNoteSpec {
  readonly freq: number; readonly delay: number; readonly duration: number; readonly peak: number; readonly type: 'sine' | 'triangle';
}

const TONE_CHIMES: Readonly<Record<NotificationSoundTone, readonly ToneNoteSpec[]>> = {
  done: [
    { freq: 659.25, delay: 0, duration: 0.13, peak: 0.14, type: 'sine' },
    { freq: 987.77, delay: 0.085, duration: 0.22, peak: 0.12, type: 'sine' },
  ],
  confirm: [
    { freq: 783.99, delay: 0, duration: 0.11, peak: 0.14, type: 'triangle' },
    { freq: 1046.5, delay: 0.11, duration: 0.16, peak: 0.14, type: 'triangle' },
  ],
  error: [
    { freq: 329.63, delay: 0, duration: 0.15, peak: 0.13, type: 'triangle' },
    { freq: 261.63, delay: 0.13, duration: 0.24, peak: 0.12, type: 'triangle' },
  ],
};

interface ManagedAudioEntry {
  readonly ctor: NotificationAudioContextCtor;
  readonly ctx: NotificationAudioContextLike;
  timer: ReturnType<typeof setTimeout> | null;
  clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
}

const cachedEntries = new WeakMap<NotificationAudioContextCtor, ManagedAudioEntry>();
const activeEntries = new Set<ManagedAudioEntry>();

function resolveSoundWindow(win?: NotificationSoundWindowLike | null): NotificationSoundWindowLike | undefined {
  if (win !== undefined) return win ?? undefined;
  return typeof globalThis.window === 'object' && globalThis.window !== null
    ? (globalThis.window as NotificationSoundWindowLike)
    : undefined;
}

function clearEntryTimer(entry: ManagedAudioEntry): void {
  if (entry.timer === null) return;
  entry.clearTimeoutFn(entry.timer);
  entry.timer = null;
}

function getOrCreateAudioEntry(Ctor: NotificationAudioContextCtor): ManagedAudioEntry {
  const existing = cachedEntries.get(Ctor);
  if (existing && existing.ctx.state !== 'closed') return existing;
  if (existing) {
    clearEntryTimer(existing);
    activeEntries.delete(existing);
  }
  const entry: ManagedAudioEntry = { ctor: Ctor, ctx: new Ctor(), timer: null, clearTimeoutFn: (id) => globalThis.clearTimeout(id) };
  cachedEntries.set(Ctor, entry);
  activeEntries.add(entry);
  return entry;
}

function safeAudioOp(fn: () => Promise<void> | undefined): Promise<void> {
  try {
    return Promise.resolve(fn()).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

function scheduleIdleSuspend(entry: ManagedAudioEntry, options?: NotificationAudioPlaybackOptions): void {
  clearEntryTimer(entry);
  const delayMs = options?.idleSuspendMs ?? NOTIFICATION_AUDIO_IDLE_SUSPEND_MS;
  if (!Number.isFinite(delayMs) || delayMs < 0) return;
  const scheduleFn = options?.scheduleTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  entry.clearTimeoutFn = options?.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  const timer = scheduleFn(() => {
    entry.timer = null;
    if (entry.ctx.state !== 'closed' && entry.ctx.state !== 'suspended') {
      void safeAudioOp(() => entry.ctx.suspend?.());
    }
  }, delayMs);
  entry.timer = timer;
  (timer as unknown as { unref?: () => void } | null)?.unref?.();
}

function disposeEntry(entry: ManagedAudioEntry): Promise<void> {
  clearEntryTimer(entry);
  if (cachedEntries.get(entry.ctor) === entry) cachedEntries.delete(entry.ctor);
  activeEntries.delete(entry);
  if (entry.ctx.state === 'closed') return Promise.resolve();
  if (typeof entry.ctx.close === 'function') return safeAudioOp(() => entry.ctx.close?.());
  return safeAudioOp(() => entry.ctx.suspend?.());
}

function collectEntriesForTarget(target?: NotificationAudioDisposeTarget | null): ManagedAudioEntry[] {
  if (target === null) return [];
  if (target === undefined) return [...activeEntries];
  if (typeof target === 'function') {
    const entry = cachedEntries.get(target);
    return entry ? [entry] : [];
  }
  if ('createOscillator' in target) return [...activeEntries].filter((entry) => entry.ctx === target);
  const entries: ManagedAudioEntry[] = [];
  for (const ctor of [target.AudioContext, target.webkitAudioContext]) {
    if (!ctor) continue;
    const entry = cachedEntries.get(ctor);
    if (entry && !entries.includes(entry)) entries.push(entry);
  }
  return entries;
}

function scheduleToneNote(ctx: NotificationAudioContextLike, baseTime: number, note: ToneNoteSpec): void {
  const start = baseTime + note.delay;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = note.type;
  osc.frequency.setValueAtTime(note.freq, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(note.peak, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + note.duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + note.duration + 0.02);
}

export function resolveNotificationSoundTone(kind: NotificationKind): NotificationSoundTone {
  if (kind === 'turn_error') return 'error';
  if (kind === 'permission_request') return 'confirm';
  return 'done';
}

export function playWebAudioNotificationTone(
  tone: NotificationSoundTone,
  win?: NotificationSoundWindowLike | null,
  options?: NotificationAudioPlaybackOptions,
): boolean {
  const target = resolveSoundWindow(win);
  if (!target) return false;
  const AudioCtor = target.AudioContext ?? target.webkitAudioContext;
  if (typeof AudioCtor !== 'function') return false;
  try {
    const entry = getOrCreateAudioEntry(AudioCtor);
    const { ctx } = entry;
    if (ctx.state === 'suspended') void safeAudioOp(() => ctx.resume?.());
    const now = typeof ctx.currentTime === 'number' ? ctx.currentTime : 0;
    for (const note of TONE_CHIMES[tone]) scheduleToneNote(ctx, now, note);
    scheduleIdleSuspend(entry, options);
    return true;
  } catch {
    return false;
  }
}

export async function disposeNotificationAudioContext(
  target?: NotificationAudioDisposeTarget | null,
): Promise<void> {
  const entries = collectEntriesForTarget(target);
  if (entries.length === 0) return;
  await Promise.all(entries.map((entry) => disposeEntry(entry)));
}

export async function playInAppNotificationSound(
  kind: NotificationKind,
  runtime?: NotificationAudioPlaybackOptions & { win?: NotificationSoundWindowLike | null },
): Promise<boolean> {
  const win = runtime && 'win' in runtime ? runtime.win : undefined;
  if (!isTauriDesktopRuntime(win)) return false;
  const tone = resolveNotificationSoundTone(kind);
  if (await playDesktopNotificationSound(tone, win)) return true;
  return playWebAudioNotificationTone(tone, win, runtime);
}
