/**
 * Purpose: Bilingual (zh-CN / en-US) i18n runtime, locale resolution, and placeholder interpolation for daemon-server.
 * Context: Bridges WorkbenchSettings.locale to daemon notifications, webhook cards, error messages, and labels.
 * Exports/Usage: Export EffectiveDaemonLocale, WorkbenchLocale, resolveDaemonLocale, getDaemonLocale, setDaemonLocale, dt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, ESM JSON import attributes) and ../contracts-settings.ts.
 */
import type { UiLocale } from '../contracts-settings.ts';
import enDaemon from './locales/en-US/daemon.json' with { type: 'json' };
import zhDaemon from './locales/zh-CN/daemon.json' with { type: 'json' };

export type WorkbenchLocale = UiLocale;
export type EffectiveDaemonLocale = 'zh-CN' | 'en-US';

type LocaleDict = Record<string, unknown>;

const LOCALE_DICTS: Readonly<Record<EffectiveDaemonLocale, LocaleDict>> = {
  'zh-CN': zhDaemon as LocaleDict,
  'en-US': enDaemon as LocaleDict,
};

let activeDaemonPreference: WorkbenchLocale = 'system';

function isNodeTestRunner(): boolean {
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))) return true;
  return process.argv.some((arg) => /\.test\.[cm]?[jt]s$/.test(arg));
}

function readSystemLocaleCandidate(): string {
  const envLocale = process.env.MBOT_LOCALE || process.env.LC_ALL || process.env.LANG;
  if (envLocale && envLocale.trim()) return envLocale.trim();
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return 'zh-CN';
  }
}

export function resolveDaemonLocale(pref: WorkbenchLocale = activeDaemonPreference): EffectiveDaemonLocale {
  if (pref === 'en-US') return 'en-US';
  if (pref === 'zh-CN') return 'zh-CN';
  if (isNodeTestRunner()) return 'zh-CN';
  const candidate = readSystemLocaleCandidate().toLowerCase();
  return candidate.startsWith('en') ? 'en-US' : 'zh-CN';
}

export function getDaemonLocale(): EffectiveDaemonLocale {
  return resolveDaemonLocale(activeDaemonPreference);
}

export function setDaemonLocale(pref: WorkbenchLocale): EffectiveDaemonLocale {
  activeDaemonPreference = pref === 'en-US' || pref === 'zh-CN' ? pref : 'system';
  return resolveDaemonLocale(activeDaemonPreference);
}

function lookupMessage(dict: LocaleDict, key: string): string | undefined {
  let cursor: unknown = dict;
  for (const segment of key.split('.')) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return typeof cursor === 'string' ? cursor : undefined;
}

function interpolateTemplate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (full, name: string) => {
    const val = params[name];
    return val === undefined ? full : String(val);
  });
}

export function dt(
  key: string,
  params?: Record<string, string | number>,
  locale: EffectiveDaemonLocale = getDaemonLocale(),
): string {
  const raw = lookupMessage(LOCALE_DICTS[locale], key) ?? lookupMessage(LOCALE_DICTS['zh-CN'], key);
  if (raw === undefined) return key;
  return interpolateTemplate(raw, params);
}
