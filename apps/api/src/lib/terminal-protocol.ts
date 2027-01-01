import {
  TERMINAL_RESUME_SUBPROTOCOL_PREFIX,
  TERMINAL_SUBPROTOCOL_PREFIX,
  type TerminalControl,
} from "@repo/contracts";
import { terminalWindowSize } from "@repo/contracts/terminal-window";
import { trustedOrigins } from "@repo/platform/engine/config/env";
import { safeWsClose, safeWsSend, type WSLike } from "./terminal-helpers";

export const HEARTBEAT_INTERVAL_MS = 25_000;
export const INITIAL_TERMINAL = { ...terminalWindowSize(), term: "xterm-256color" } as const;

export type TerminalErrorCode =
  | "ssh_auth"
  | "ssh_connect"
  | "server_not_found"
  | "max_sessions"
  | "idle_timeout"
  | "session_cap"
  | "resume_failed"
  | "server_error"
  | "not_supported"
  | "not_deployed";

export function isAllowedOrigin(origin: string | null): boolean {
  return !!origin && trustedOrigins.includes(origin);
}

/** Preserve a presented empty ticket so the controller rejects it before cookie fallback. */
export function terminalProtocols(header: string | undefined) {
  const protocols = header?.split(",").map(part => part.trim()) ?? [];
  const tokenProto = protocols.find(part => part.startsWith(TERMINAL_SUBPROTOCOL_PREFIX));
  const resume = protocols.find(part => part.startsWith(TERMINAL_RESUME_SUBPROTOCOL_PREFIX));
  return {
    tokenProto,
    token: tokenProto?.slice(TERMINAL_SUBPROTOCOL_PREFIX.length) ?? "",
    resumeToken: resume?.slice(TERMINAL_RESUME_SUBPROTOCOL_PREFIX.length) ?? "",
  };
}

export function parseTerminalControl(data: string) {
  try {
    const msg = JSON.parse(data);
    if (msg?.type === "resize") {
      const size = terminalWindowSize(Number(msg.cols), Number(msg.rows), { cols: 1, rows: 1 });
      return { type: "resize" as const, ...size };
    }
    if (msg?.type === "ping") return { type: "ping" as const };
    if (msg?.type === "close") return { type: "close" as const };
  } catch {
    // diagnostics-ignore: Ignore malformed client frames without sending an error or closing a live shell.
    return;
  }
}

type ControlOut = Exclude<TerminalControl, { type: "error" }> |
  { type: "error"; code: TerminalErrorCode; message: string };

export function sendControl(ws: WSLike, msg: ControlOut): void {
  safeWsSend(ws, JSON.stringify(msg));
}

/** The upgrade is already committed. Send a single error frame and close on open. */
export function openInitFailure(code: TerminalErrorCode, message: string, closeCode: number) {
  return {
    onOpen(_evt: unknown, ws: WSLike) {
      sendControl(ws, { type: "error", code, message });
      safeWsClose(ws, closeCode, code);
    },
    onMessage() {},
    onClose() {},
    onError() {},
  };
}
