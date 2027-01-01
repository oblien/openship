export const TERMINAL_COLS_MAX = 1000;
export const TERMINAL_ROWS_MAX = 500;

const defaultWindow = { cols: 80, rows: 24 };

function dimension(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

/** PTYs start at 80×24. A malformed resize on the wire falls back to the minimum instead. */
export function terminalWindowSize(cols?: number, rows?: number, fallback = defaultWindow) {
  return {
    cols: dimension(cols, fallback.cols, TERMINAL_COLS_MAX),
    rows: dimension(rows, fallback.rows, TERMINAL_ROWS_MAX),
  };
}
