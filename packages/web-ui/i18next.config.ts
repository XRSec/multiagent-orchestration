/**
 * Purpose: i18next-cli configuration for extracting and validating Web UI translation keys.
 * Context: Scans src TS/TSX sources (excluding tests) into 10 namespaced zh-CN/en-US JSON dictionaries.
 * Exports/Usage: Consumed by i18next-cli commands inside packages/web-ui.
 * Prerequisites: i18next-cli >= 1.98.0.
 */
import { defineConfig } from 'i18next-cli';

export default defineConfig({
  locales: ['zh-CN', 'en-US'],
  extract: {
    input: ['src/**/*.{ts,tsx}'],
    ignore: ['**/*.test.{ts,tsx}', 'src/**/*.d.ts', 'tests/**'],
    output: 'src/i18n/locales/{{language}}/{{namespace}}.json',
    defaultNS: 'common',
    primaryLanguage: 'zh-CN',
    secondaryLanguages: ['en-US'],
    functions: ['t', 'i18n.t', 'i18next.t'],
    transComponents: ['Trans'],
    indentation: 2,
    sort: true,
    removeUnusedKeys: false,
  },
  types: {
    input: ['src/i18n/locales/zh-CN/*.json'],
    output: 'src/i18n/types.ts',
    resourcesFile: 'src/i18n/index.ts',
    indentation: 2,
  },
});
