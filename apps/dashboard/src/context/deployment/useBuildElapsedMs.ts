"use client";

import { useEffect, useState } from "react";
import { isBuildClockRunning, resolveBuildElapsedMs, type BuildTimingState, type DeploymentState } from "./types";

/** Both build views use timestamps, so throttled background tabs catch up on
 *  their next render. The interval only schedules renders; it is not the clock. */
function useClockTick(running: boolean) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);
}

export function useBuildElapsedMs(state: BuildTimingState): number | null {
  useClockTick(isBuildClockRunning(state));
  return resolveBuildElapsedMs(state);
}

export function useDeploymentElapsedMs(state: DeploymentState): number | null {
  const start = Date.parse(state.deploymentStartedAt ?? "");
  const end = Date.parse(state.deploymentFinishedAt ?? "");
  const live = state.isDeploying && !state.deploymentSuccess && !state.deploymentFailed && !state.deploymentCanceled;
  const ticking = Number.isFinite(start) && !Number.isFinite(end) && live;
  useClockTick(ticking);
  if (ticking) return Math.max(0, Date.now() - start);
  return end >= start ? end - start : null;
}
