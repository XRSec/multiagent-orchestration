/**
 * Purpose: Frontend mirror of daemon-server terminal wire contracts plus UI terminal tab state types.
 * Context: Consumed by api/terminalClient.ts and features/terminal/*; keeps strict alignment with packages/daemon-server/src/contracts-terminal.ts.
 * Exports/Usage: Import terminal wire constants and types from './terminal.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */

export const MAX_TERMINALS_PER_CONVERSATION = 6;
export const MAX_INPUT_CHUNK_BYTES = 64 * 1024;
export const TERMINAL_BINARY_FRAME_DATA = 0x01;
export const TERMINAL_BINARY_FRAME_REPLAY = 0x02;
export const TERMINAL_DEFAULT_COLS = 80;
export const TERMINAL_DEFAULT_ROWS = 24;
export const TERMINAL_MIN_COLS = 10;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MIN_ROWS = 4;
export const TERMINAL_MAX_ROWS = 200;

export type TerminalSessionStatus = 'running' | 'exited';

export type TerminalProgressKind = 'hidden' | 'normal' | 'error' | 'indeterminate' | 'paused';

export interface TerminalProgressState {
  readonly state: TerminalProgressKind;
  readonly progress: number | null;
}

export type TerminalConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'error';

export interface TerminalShellInfo {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly isDefault: boolean;
}

export interface TerminalShellsResponse {
  readonly defaultShellId: string;
  readonly shells: readonly TerminalShellInfo[];
}

export interface TerminalSessionInfo {
  readonly id: string;
  readonly conversationId: string;
  readonly title: string;
  readonly cwd: string;
  readonly shellId: string;
  readonly shellName: string;
  readonly pid: number | null;
  readonly cols: number;
  readonly rows: number;
  readonly status: TerminalSessionStatus;
  readonly exitCode: number | null;
  readonly exitSignal: number | null;
  readonly useSafeRmShim: boolean;
  readonly createdAt: string;
  readonly exitedAt: string | null;
  readonly liveCwd?: string;
  readonly progress?: TerminalProgressState;
}
export type TerminalSessionSummary = TerminalSessionInfo;

export interface CreateTerminalInput {
  readonly conversationId: string;
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly shellId?: string;
  readonly title?: string;
  readonly useSafeRmShim?: boolean;
}

export interface TerminalWsTicketResponse {
  readonly ticket: string;
  readonly expiresAt: string;
  readonly ttlMs: number;
}

export type TerminalClientControlMessage =
  | { readonly type: 'resize'; readonly cols: number; readonly rows: number }
  | { readonly type: 'claim_size'; readonly cols: number; readonly rows: number }
  | { readonly type: 'ping'; readonly ts?: number };

export type TerminalServerControlMessage =
  | {
      readonly type: 'ready';
      readonly terminalId: string;
      readonly pid: number | null;
      readonly shellId: string;
      readonly cwd: string;
      readonly cols: number;
      readonly rows: number;
      readonly status: TerminalSessionStatus;
      readonly exitCode: number | null;
      readonly exitSignal: number | null;
      readonly replayBytes: number;
      readonly useSafeRmShim: boolean;
      readonly liveCwd?: string;
      readonly progress?: TerminalProgressState;
    }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: number | null; readonly exitedAt: string }
  | { readonly type: 'title'; readonly title: string }
  | { readonly type: 'cwd'; readonly cwd: string }
  | { readonly type: 'progress'; readonly progress: TerminalProgressState }
  | { readonly type: 'overflow_resync'; readonly replayBytes: number }
  | { readonly type: 'pong'; readonly ts?: number }
  | { readonly type: 'error'; readonly code: string; readonly message: string };

export interface TerminalTabRecord {
  readonly session: TerminalSessionInfo;
  readonly connectionState: TerminalConnectionState;
  readonly errorMessage: string | null;
  readonly hasUnreadActivity: boolean;
}
