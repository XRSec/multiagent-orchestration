/**
 * Purpose: Barrel export for the MBot first-class project registry, worktree folding, and repository cloner subsystem.
 * Context: Provides a clean module boundary under packages/daemon-server/src/projects/.
 * Exports/Usage: Re-exports worktree-path-folding, project-repository-url, project-store, and project-service symbols.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export * from './worktree-path-folding.ts';
export * from './project-repository-url.ts';
export * from './project-store.ts';
export * from './project-icon-discovery.ts';
export * from './project-auto-icon.ts';
export * from './project-runtime-context.ts';
export * from './worktree-include-and-restore.ts';
export * from './project-service.ts';
