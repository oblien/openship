import { describe, expect, it } from "vitest";
import { diagramFrame } from "./export-diagram";

describe("topology PNG framing", () => {
  const origin = { left: 0, top: 0 };

  it("keeps offscreen nodes, paths and labels in the same frame at any zoom", () => {
    const items = [
      { left: -150, top: -60, right: 100, bottom: 50 },
      { left: 220, top: 180, right: 470, bottom: 290 },
      { left: 100, top: 0, right: 500, bottom: 180 },
      { left: 360, top: -80, right: 530, bottom: -50 },
    ];
    const frame = diagramFrame(origin, 1, items);
    expect(frame).toMatchObject({
      width: 1520,
      height: 900,
      style: { transform: "scale(2) translate(190px, 120px)" },
    });
    const pan = { left: 378, top: -309 };
    const zoom = 0.57;
    const moved = items.map(({ left, top, right, bottom }) => ({
      left: pan.left + left * zoom,
      top: pan.top + top * zoom,
      right: pan.left + right * zoom,
      bottom: pan.top + bottom * zoom,
    }));
    expect(diagramFrame(pan, zoom, moved)).toEqual(frame);
  });

  it.each([
    [40000, 700],
    [640, 18000],
    [7000, 6100],
  ])("limits canvas memory without cropping a %i × %i graph", (right, bottom) => {
    const { width, height } = diagramFrame(origin, 1, [{ ...origin, right, bottom }]);
    expect(Math.max(width, height)).toBeLessThanOrEqual(8192);
    expect(width * height).toBeLessThanOrEqual(16_000_000);
    expect(Math.abs(width - (height * (right + 80)) / (bottom + 80))).toBeLessThan(
      1 + (right + 80) / (bottom + 80),
    );
  });

  it("refuses an empty or unmeasurable viewport", () => {
    expect(() => diagramFrame(origin, 1, [])).toThrow();
    expect(() => diagramFrame(origin, 0, [{ ...origin, right: 12, bottom: 10 }])).toThrow();
  });
});
