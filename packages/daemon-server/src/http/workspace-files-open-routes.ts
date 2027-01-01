/**
 * Purpose: Loopback-guarded HTTP REST routes for listing local Open With apps and launching workspace files externally.
 * Context: Mounted under /api/files/open-apps and /api/files/open in workspace-files-routes.ts for GlobalFileViewerHost.
 * Exports/Usage: Export buildWorkspaceOpenWithRoutes and WorkspaceOpenWithDeps from './workspace-files-open-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zod, ./remote-access-guard.ts, ./workspace-files-open-apps.ts.
 */
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import type { DaemonServiceFacade } from '../contracts.ts';
import { isDirectLoopbackRequest } from './remote-access-guard.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import {
  detectInstalledOpenApps,
  launchFileWithSystem,
  type OpenWithAppOption,
  type OpenWithMode,
} from './workspace-files-open-apps.ts';
import { httpErr } from './workspace-files-roots.ts';
import { resolveWorkspaceRegularFile } from './workspace-files-routes.ts';

export interface WorkspaceOpenWithDeps {
  readonly isLoopback?: (req: IncomingMessage) => boolean;
  readonly detectApps?: (options?: { filePath?: string }) => Promise<OpenWithAppOption[]>;
  readonly launchFile?: (input: {
    targetPath: string;
    mode: OpenWithMode;
    appId?: string;
  }) => Promise<{ appId?: string; appName?: string }>;
}

const OpenWithBodySchema = z.object({
  path: z.string().refine((val) => val.trim().length > 0 && !val.includes('\0'), {
    message: 'Field "path" must be a non-empty string without null bytes.',
  }),
  cwd: z.string().optional(),
  conversationId: z.string().optional(),
  mode: z.enum(['default', 'reveal', 'app']).default('default'),
  appId: z.string().optional(),
});

export function buildWorkspaceOpenWithRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  deps?: WorkspaceOpenWithDeps,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  const checkLoopback = deps?.isLoopback ?? isDirectLoopbackRequest;
  const detectApps = deps?.detectApps ?? detectInstalledOpenApps;
  const launchFile = deps?.launchFile ?? launchFileWithSystem;

  return [
    route('GET', '/api/files/open-apps', async ({ req, res, url }) => {
      if (!checkLoopback(req)) {
        sendJson(res, 200, {
          ok: true,
          data: { localOpenAvailable: false, platform: process.platform, apps: [] },
        });
        return;
      }
      const rawPath = url.searchParams.get('path')?.trim() || undefined;
      const apps = await detectApps({ filePath: rawPath });
      sendJson(res, 200, {
        ok: true,
        data: { localOpenAvailable: true, platform: process.platform, apps },
      });
    }),
    route('POST', '/api/files/open', async ({ req, res }) => {
      if (!checkLoopback(req)) {
        throw httpErr(403, 'LOCAL_ONLY', 'Opening files in local applications is only available from localhost.');
      }
      const body = parseSchema(OpenWithBodySchema, await readJsonBody(req));
      const { targetPath } = await resolveWorkspaceRegularFile(
        facade,
        body.path,
        body.cwd ?? null,
        body.conversationId ?? null,
      );
      const launched = await launchFile({
        targetPath,
        mode: body.mode,
        appId: body.appId,
      });
      sendJson(res, 200, {
        ok: true,
        data: {
          opened: true,
          mode: body.mode,
          ...(launched.appId ? { appId: launched.appId } : {}),
          ...(launched.appName ? { appName: launched.appName } : {}),
          path: targetPath,
        },
      });
    }),
  ];
}
