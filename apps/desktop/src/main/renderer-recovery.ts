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
  window.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || window.isDestroyed() || !isCurrent()) return;
    report(details);
    if (!["crashed", "oom", "abnormal-exit", "killed"].includes(details.reason)) return;
    if (Date.now() - lastRecovery < 60_000) {
      const choice = dialog.showMessageBoxSync(window, {
        type: "error",
        message: "The dashboard stopped responding again.",
        detail: "You can reopen the dashboard in this window.",
        buttons: ["Reopen dashboard", "Close window"],
        cancelId: 1,
      });
      if (choice !== 0) {
        window.close();
        return;
      }
    }
    lastRecovery = Date.now();
    reopen();
  });
}
