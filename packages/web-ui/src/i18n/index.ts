/**
 * Purpose: Central i18next + react-i18next initialization and namespace resource registry.
 * Context: Bundles all 10 zh-CN/en-US JSON dictionaries synchronously for browser React and Node SSR.
 * Exports/Usage: Exports I18N_NAMESPACES, i18n, initUiI18n, and re-exports locale/formatter helpers.
 * Prerequisites: i18next, react-i18next, ./types.ts, ./formatters.ts, Node >= 22.18 ESM JSON imports.
 */
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import './types.ts';
import {
  ensureStoredUiLocaleSynced,
  getEffectiveUiLocale,
  syncDocumentLanguage,
} from './formatters.ts';
import chatEn from './locales/en-US/chat.json' with { type: 'json' };
import commonEn from './locales/en-US/common.json' with { type: 'json' };
import composerEn from './locales/en-US/composer.json' with { type: 'json' };
import homeEn from './locales/en-US/home.json' with { type: 'json' };
import partnersEn from './locales/en-US/partners.json' with { type: 'json' };
import providersEn from './locales/en-US/providers.json' with { type: 'json' };
import routinesEn from './locales/en-US/routines.json' with { type: 'json' };
import settingsEn from './locales/en-US/settings.json' with { type: 'json' };
import sidebarEn from './locales/en-US/sidebar.json' with { type: 'json' };
import workspaceEn from './locales/en-US/workspace.json' with { type: 'json' };
import chatZh from './locales/zh-CN/chat.json' with { type: 'json' };
import commonZh from './locales/zh-CN/common.json' with { type: 'json' };
import composerZh from './locales/zh-CN/composer.json' with { type: 'json' };
import homeZh from './locales/zh-CN/home.json' with { type: 'json' };
import partnersZh from './locales/zh-CN/partners.json' with { type: 'json' };
import providersZh from './locales/zh-CN/providers.json' with { type: 'json' };
import routinesZh from './locales/zh-CN/routines.json' with { type: 'json' };
import settingsZh from './locales/zh-CN/settings.json' with { type: 'json' };
import sidebarZh from './locales/zh-CN/sidebar.json' with { type: 'json' };
import workspaceZh from './locales/zh-CN/workspace.json' with { type: 'json' };

export const I18N_NAMESPACES = [
  'common',
  'sidebar',
  'chat',
  'composer',
  'home',
  'partners',
  'routines',
  'workspace',
  'settings',
  'providers',
] as const;

export type I18nNamespace = (typeof I18N_NAMESPACES)[number];

const resources = {
  'zh-CN': {
    common: commonZh,
    sidebar: sidebarZh,
    chat: chatZh,
    composer: composerZh,
    home: homeZh,
    partners: partnersZh,
    routines: routinesZh,
    workspace: workspaceZh,
    settings: settingsZh,
    providers: providersZh,
  },
  'en-US': {
    common: commonEn,
    sidebar: sidebarEn,
    chat: chatEn,
    composer: composerEn,
    home: homeEn,
    partners: partnersEn,
    routines: routinesEn,
    workspace: workspaceEn,
    settings: settingsEn,
    providers: providersEn,
  },
} as const;

export function initUiI18n(): typeof i18next {
  ensureStoredUiLocaleSynced();
  const effective = getEffectiveUiLocale();
  if (!i18next.isInitialized) {
    void i18next.use(initReactI18next).init({
      resources,
      lng: effective,
      fallbackLng: 'zh-CN',
      supportedLngs: ['zh-CN', 'en-US'],
      ns: [...I18N_NAMESPACES],
      defaultNS: 'common',
      fallbackNS: 'common',
      initAsync: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    });
  } else if (i18next.language !== effective) {
    void i18next.changeLanguage(effective);
  }
  syncDocumentLanguage(effective);
  return i18next;
}

export const i18n = initUiI18n();

export {
  UI_LOCALE_STORAGE_KEY,
  compareLocaleText,
  formatLocaleDateTime,
  formatLocaleTime,
  getEffectiveUiLocale,
  getStoredUiLocale,
  getUiLocale,
  resolveEffectiveLocale,
  setUiLocale,
  subscribeUiLocale,
  type EffectiveUiLocale,
} from './formatters.ts';
