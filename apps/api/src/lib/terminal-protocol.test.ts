import { describe, expect, it, vi } from "vitest";
import { TERMINAL_RESUME_SUBPROTOCOL_PREFIX, TERMINAL_SUBPROTOCOL_PREFIX } from "@repo/contracts";
import { isAllowedOrigin, parseTerminalControl, terminalProtocols } from "./terminal-protocol";

vi.mock("@repo/platform/engine/config/env", () => ({ trustedOrigins: ["https://dashboard.example"] }));

describe("terminal wire protocol", () => {
  it("matches a configured origin exactly", () => {
    expect(isAllowedOrigin("https://dashboard.example")).toBe(true);
    expect(isAllowedOrigin("https://dashboard.example:444")).toBe(false);
    expect(isAllowedOrigin(null)).toBe(false);
  });

  it("distinguishes a missing subprotocol from a present empty ticket", () => {
    expect(terminalProtocols(undefined)).toEqual({ tokenProto: undefined, token: "", resumeToken: "" });
    expect(terminalProtocols(TERMINAL_SUBPROTOCOL_PREFIX)).toEqual({
      tokenProto: TERMINAL_SUBPROTOCOL_PREFIX, token: "", resumeToken: "",
    });
  });

  it("reads the first matching subprotocol and keeps the resume field independent", () => {
    const tokenProto = TERMINAL_SUBPROTOCOL_PREFIX + "test";
    expect(terminalProtocols(`v2, ${TERMINAL_RESUME_SUBPROTOCOL_PREFIX}resume, ${tokenProto}, ${tokenProto}2`))
      .toEqual({ tokenProto, token: "test", resumeToken: "resume" });
  });

  it("clamps resize messages and ignores unknown or malformed input", () => {
    expect(parseTerminalControl('{"type":"resize","cols":"60.9","rows":800}'))
      .toEqual({ type: "resize", cols: 60, rows: 500 });
    expect(parseTerminalControl('{"type":"resize"}')).toEqual({ type: "resize", cols: 1, rows: 1 });
    expect(parseTerminalControl('{"type":"ping"}')).toEqual({ type: "ping" });
    expect(parseTerminalControl('{"type":"close"}')).toEqual({ type: "close" });
    for (const data of ["invalid", "null", "{}", '{"type":"other"}']) {
      expect(parseTerminalControl(data)).toBeUndefined();
    }
  });
});
