/**
 * Purpose: TypeScript module augmentation registering Web UI i18next namespace resources.
 * Context: Provides compile-time key and interpolation typing for all 10 Web UI translation namespaces.
 * Exports/Usage: Side-effect imported by src/i18n/index.ts to augment i18next CustomTypeOptions.
 * Prerequisites: Node >= 22.18.0 ESM JSON import attributes, erasableSyntaxOnly, verbatimModuleSyntax.
 */
import type chat from './locales/zh-CN/chat.json';
import type common from './locales/zh-CN/common.json';
import type composer from './locales/zh-CN/composer.json';
import type home from './locales/zh-CN/home.json';
import type partners from './locales/zh-CN/partners.json';
import type providers from './locales/zh-CN/providers.json';
import type routines from './locales/zh-CN/routines.json';
import type settings from './locales/zh-CN/settings.json';
import type sidebar from './locales/zh-CN/sidebar.json';
import type workspace from './locales/zh-CN/workspace.json';

export interface UiI18nResources {
  readonly common: typeof common;
  readonly sidebar: typeof sidebar;
  readonly chat: typeof chat;
  readonly composer: typeof composer;
  readonly home: typeof home;
  readonly partners: typeof partners;
  readonly routines: typeof routines;
  readonly workspace: typeof workspace;
  readonly settings: typeof settings;
  readonly providers: typeof providers;
}

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    resources: UiI18nResources;
  }
}
