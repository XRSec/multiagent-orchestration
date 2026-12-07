/**
 * Purpose: Barrel entrypoint for @multiagent/daemon-server SQLite persistence modules.
 * Context: Re-exports DaemonSqliteStore, scope key builder, and database initializer.
 * Exports/Usage: Import { DaemonSqliteStore, buildScopeKey } from './db/index.ts'.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite.
 */
export { DaemonSqliteStore, buildScopeKey } from './sqlite-store.ts';
export { DaemonImportStore } from './import-store.ts';
export { initializeDatabase } from './schema.ts';
export { initializeBlackboardSchema } from './blackboard-schema.ts';
