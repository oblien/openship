import { describe, expect, it } from "vitest";
import { terminalWindowSize } from "./terminal-window";

describe("terminal window size", () => {
  it("uses the initial size independently for missing and non-finite dimensions", () => {
    expect(terminalWindowSize()).toEqual({ cols: 80, rows: 24 });
    expect(terminalWindowSize(NaN, 40)).toEqual({ cols: 80, rows: 40 });
    expect(terminalWindowSize(100, Infinity)).toEqual({ cols: 100, rows: 24 });
  });

  it("floors fractional dimensions and clamps both axes", () => {
    expect(terminalWindowSize(90.9, 42.1)).toEqual({ cols: 90, rows: 42 });
    expect(terminalWindowSize(0, -2)).toEqual({ cols: 1, rows: 1 });
    expect(terminalWindowSize(1001, 501)).toEqual({ cols: 1000, rows: 500 });
  });
});
