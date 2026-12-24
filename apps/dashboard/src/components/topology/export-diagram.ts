type Bounds = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

// React Flow positions the whole graph in a single translated, scaled viewport.
// Measure rendered paths and labels too, including those outside the node bounds.
export function diagramFrame(
  origin: Pick<DOMRect, "left" | "top">,
  zoom: number,
  elements: Bounds[],
) {
  if (!elements.length || !Number.isFinite(zoom) || zoom <= 0) {
    throw new Error("The topology is not ready to export.");
  }
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const rect of elements) {
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  const padding = 40;
  const width = Math.round((right - left) / zoom) + padding * 2;
  const height = Math.round((bottom - top) / zoom) + padding * 2;
  // Prefer 2x output, limiting both canvas dimensions and total pixel memory.
  const scale = Math.min(2, 8192 / width, 8192 / height, Math.sqrt(16_000_000 / (width * height)));
  const x = padding - Math.round((left - origin.left) / zoom);
  const y = padding - Math.round((top - origin.top) / zoom);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
    style: { transformOrigin: "0 0", transform: `scale(${scale}) translate(${x}px, ${y}px)` },
  };
}

export async function downloadDiagram(viewport: HTMLElement, name: string) {
  const [{ domToBlob }] = await Promise.all([import("modern-screenshot"), document.fonts.ready]);
  if (!viewport.isConnected || !viewport.querySelector(".react-flow__node")) {
    throw new Error("The topology is no longer available.");
  }
  const style = getComputedStyle(viewport);
  const items = viewport.querySelectorAll(
    ".react-flow__node, .react-flow__edge-path, .scale-edge-label",
  );
  const frame = diagramFrame(
    viewport.getBoundingClientRect(),
    new DOMMatrixReadOnly(style.transform).a,
    Array.from(items, (element) => element.getBoundingClientRect()),
  );
  const image = await domToBlob(viewport, {
    ...frame,
    type: "image/png",
    backgroundColor: style.getPropertyValue("--th-card-on-page").trim(),
    // Computed colors and sizes are resolved. Avoid copying the entire theme onto every SVG path.
    includeStyleProperties: Array.from(style).filter((key) => !key.startsWith("--")),
    fetch: { requestInit: { referrerPolicy: "no-referrer" } },
    onCloneNode(clone) {
      // React Flow draws edges outside their individual SVG viewports.
      if (clone instanceof HTMLElement) {
        for (const svg of clone.querySelectorAll<SVGSVGElement>(".react-flow__edges > svg")) {
          svg.style.overflow = "visible";
        }
      }
    },
  });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(image);
  const stem = name
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 100);
  link.download = `${stem || "openship"}-topology.png`;
  try {
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
}
