"use client";

import { memo } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  Position,
  getBezierPath,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type XYPosition,
  type Rect,
} from "@xyflow/react";

export type ConnectionPath = {
  via: XYPosition[];
  direct: boolean;
  label?: Rect;
};

export type ScaleFlowEdge = Edge<
  {
    label: string;
    showLabel?: boolean;
    related?: boolean;
    enabled?: boolean;
    targetGutter?: number;
    path?: ConnectionPath;
  },
  "traffic"
>;

// Route through the reserved gaps between ranks, including the label center.
// Endpoints always come from the actual React Flow handles.
function routedPath(
  via: ConnectionPath["via"],
  start: XYPosition,
  end: XYPosition,
  vertical: boolean,
): [string, number, number] {
  let d = `M${start.x},${start.y}`;
  let previous = start;
  for (const p of [...via, end]) {
    const midX = (previous.x + p.x) / 2;
    const midY = (previous.y + p.y) / 2;
    d += vertical
      ? ` C${previous.x},${midY} ${p.x},${midY} ${p.x},${p.y}`
      : ` C${midX},${previous.y} ${midX},${p.y} ${p.x},${p.y}`;
    previous = p;
  }
  const middle = via[Math.floor(via.length / 2)];
  return [d, middle?.x ?? (start.x + end.x) / 2, middle?.y ?? (start.y + end.y) / 2];
}

export const TrafficEdge = memo(function TrafficEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  data,
  selected,
}: EdgeProps<ScaleFlowEdge>) {
  const ends = { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition };
  const [path, labelX, labelY] = data?.path
    ? data.path.direct
      ? getBezierPath(ends)
      : routedPath(
          data.path.via,
          { x: sourceX, y: sourceY },
          { x: targetX, y: targetY },
          sourcePosition === Position.Bottom,
        )
    : getSmoothStepPath({
        ...ends,
        centerX:
          data?.targetGutter !== undefined && targetX > sourceX
            ? Math.max(sourceX, targetX - data.targetGutter)
            : undefined,
        borderRadius: 18,
      });
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        className={`scale-traffic-edge${selected ? " is-selected" : ""}${data?.enabled === false ? " is-disabled" : ""}`}
        interactionWidth={24}
      />
      {(selected || data?.showLabel) && (
        <EdgeLabelRenderer>
          <span
            title={data?.label}
            data-related={data?.related || undefined}
            className={`scale-edge-label${selected ? " is-selected" : ""}`}
            style={{
              transform: `translate(-50%, -50%) translate(${data?.path?.label?.x ?? labelX}px, ${data?.path?.label?.y ?? labelY}px)`,
            }}
          >
            {data?.label}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  );
});
