/**
 * Purpose: Frozen Zod schemas, constants, and TypeScript wire contracts for MBot integrated terminals.
 * Context: Shared between daemon-server PTY manager, HTTP routes, WebSocket gateway, and mirrored in web-ui types/terminal.ts.
 * Exports/Usage: Import schemas, constants, and inferred types from './contracts-terminal.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zod.
 */
import { z } from 'zod';

export const MAX_TERMINALS_GLOBAL = 16;
export const MAX_TERMINALS_PER_CONVERSATION = 6;
export const MAX_INPUT_CHUNK_BYTES = 64 * 1024;
export const TERMINAL_REPLAY_BUFFER_BYTES = 256 * 1024;
export const TERMINAL_WS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
export const TERMINAL_OUTPUT_COALESCE_MS = 5;
export const TERMINAL_WS_TICKET_TTL_MS = 30_000;

export const TERMINAL_BINARY_FRAME_DATA = 0x01;
export const TERMINAL_BINARY_FRAME_REPLAY = 0x02;

export const TERMINAL_DEFAULT_COLS = 80;
export const TERMINAL_DEFAULT_ROWS = 24;
export const TERMINAL_MIN_COLS = 10;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MIN_ROWS = 4;
export const TERMINAL_MAX_ROWS = 200;

export const TerminalSessionStatusSchema = z.enum(['running', 'exited']);
export type TerminalSessionStatus = z.infer<typeof TerminalSessionStatusSchema>;

export const TerminalProgressKindSchema = z.enum(['hidden', 'normal', 'error', 'indeterminate', 'paused']);
export type TerminalProgressKind = z.infer<typeof TerminalProgressKindSchema>;

export const TerminalProgressStateSchema = z.object({
  state: TerminalProgressKindSchema,
  progress: z.number().int().min(0).max(100).nullable(),
});
export type TerminalProgressState = z.infer<typeof TerminalProgressStateSchema>;

export const TerminalShellInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()),
  isDefault: z.boolean(),
});
export type TerminalShellInfo = z.infer<typeof TerminalShellInfoSchema>;

export const TerminalShellsResponseSchema = z.object({
  defaultShellId: z.string().min(1),
  shells: z.array(TerminalShellInfoSchema),
});
export type TerminalShellsResponse = z.infer<typeof TerminalShellsResponseSchema>;

export const TerminalSessionInfoSchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  title: z.string().min(1),
  cwd: z.string().min(1),
  shellId: z.string().min(1),
  shellName: z.string().min(1),
  pid: z.number().int().nullable(),
  cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS),
  rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS),
  status: TerminalSessionStatusSchema,
  exitCode: z.number().int().nullable(),
  exitSignal: z.number().int().nullable(),
  useSafeRmShim: z.boolean(),
  createdAt: z.string().min(1),
  exitedAt: z.string().nullable(),
  liveCwd: z.string().min(1).optional(),
  progress: TerminalProgressStateSchema.optional(),
});
export type TerminalSessionInfo = z.infer<typeof TerminalSessionInfoSchema>;
export type TerminalSessionSummary = TerminalSessionInfo;

export const CreateTerminalInputSchema = z.object({
  conversationId: z.string().min(1),
  cwd: z.string().min(1).optional(),
  cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS).optional(),
  rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS).optional(),
  shellId: z.string().min(1).optional(),
  title: z.string().min(1).max(80).optional(),
  useSafeRmShim: z.boolean().optional(),
});
export type CreateTerminalInput = z.infer<typeof CreateTerminalInputSchema>;

export const TerminalResizeInputSchema = z.object({
  cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS),
  rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS),
});
export type TerminalResizeInput = z.infer<typeof TerminalResizeInputSchema>;

export const TerminalWsTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string().min(1),
  ttlMs: z.number().int().positive(),
});
export type TerminalWsTicketResponse = z.infer<typeof TerminalWsTicketResponseSchema>;

export const TerminalClientControlMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('resize'),
    cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS),
    rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS),
  }),
  z.object({
    type: z.literal('claim_size'),
    cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS),
    rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().optional(),
  }),
]);
export type TerminalClientControlMessage = z.infer<typeof TerminalClientControlMessageSchema>;

export const TerminalServerControlMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    terminalId: z.string().min(1),
    pid: z.number().int().nullable(),
    shellId: z.string().min(1),
    cwd: z.string().min(1),
    cols: z.number().int().min(TERMINAL_MIN_COLS).max(TERMINAL_MAX_COLS),
    rows: z.number().int().min(TERMINAL_MIN_ROWS).max(TERMINAL_MAX_ROWS),
    status: TerminalSessionStatusSchema,
    exitCode: z.number().int().nullable(),
    exitSignal: z.number().int().nullable(),
    replayBytes: z.number().int().nonnegative(),
    useSafeRmShim: z.boolean(),
    liveCwd: z.string().min(1).optional(),
    progress: TerminalProgressStateSchema.optional(),
  }),
  z.object({
    type: z.literal('exit'),
    code: z.number().int().nullable(),
    signal: z.number().int().nullable(),
    exitedAt: z.string().min(1),
  }),
  z.object({
    type: z.literal('title'),
    title: z.string(),
  }),
  z.object({
    type: z.literal('cwd'),
    cwd: z.string().min(1),
  }),
  z.object({
    type: z.literal('progress'),
    progress: TerminalProgressStateSchema,
  }),
  z.object({
    type: z.literal('overflow_resync'),
    replayBytes: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().optional(),
  }),
  z.object({
    type: z.literal('error'),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type TerminalServerControlMessage = z.infer<typeof TerminalServerControlMessageSchema>;

export function clampTerminalDimensions(
  cols: number | undefined,
  rows: number | undefined,
): { cols: number; rows: number } {
  const safeCols = Number.isFinite(cols)
    ? Math.min(TERMINAL_MAX_COLS, Math.max(TERMINAL_MIN_COLS, Math.floor(cols!)))
    : TERMINAL_DEFAULT_COLS;
  const safeRows = Number.isFinite(rows)
    ? Math.min(TERMINAL_MAX_ROWS, Math.max(TERMINAL_MIN_ROWS, Math.floor(rows!)))
    : TERMINAL_DEFAULT_ROWS;
  return { cols: safeCols, rows: safeRows };
}
