import { reportCaughtError } from "@repo/core/diagnostics";
import { dialog, type BrowserWindow, type RenderProcessGoneDetails } from "electron";

/** Reopen the trusted startup view in the same session. A repeated crash requires
 * a user decision so a broken page cannot keep restarting the renderer. */
export function recoverRenderer(
  window: BrowserWindow,
  isCurrent: () => boolean,
  reopen: () => void,
  report: (details: RenderProcessGoneDetails) => void,
) {
  let lastRecovery = -Infinity;
  let prompting = false;
  const active = () => !window.isDestroyed() && isCurrent();
  window.webContents.on("render-process-gone", async (_event, details) => {
    if (details.reason === "clean-exit" || !active()) return;
    report(details);
    if (prompting || !["crashed", "oom", "abnormal-exit", "killed"].includes(details.reason)) return;
    if (performance.now() - lastRecovery < 60_000) {
      prompting = true;
      try {
        const { response } = await dialog.showMessageBox(window, {
          type: "error",
          message: "The dashboard closed unexpectedly again.",
          detail: "Reopen the dashboard or close this window.",
          buttons: ["Reopen dashboard", "Close window"],
          cancelId: 1,
        });
        if (!active()) return;
        if (response !== 0) {
          window.close();
          return;
        }
      } catch (error) {
        if (active()) reportCaughtError(error, "desktop/main/renderer-recovery");
        return;
      } finally {
        prompting = false;
      }
    }
    lastRecovery = performance.now();
    reopen();
  });
}
