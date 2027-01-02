import { useRef } from "react";
import { useHotkeys } from "react-hotkeys-hook";

const REPEAT_INTERVAL_MS = 100;

export function useMailArrowKeys(
  move: (direction: "up" | "down", behavior: ScrollBehavior) => void,
  enabled: boolean,
) {
  const lastMoveTime = useRef(0);

  // Single and held keys must use the same form-control and contenteditable exclusions.
  useHotkeys(
    "ArrowUp,ArrowDown",
    (event) => {
      const now = Date.now();
      if (event.repeat && now - lastMoveTime.current < REPEAT_INTERVAL_MS) return;
      lastMoveTime.current = now;
      move(event.code === "ArrowUp" ? "up" : "down", event.repeat ? "auto" : "smooth");
    },
    {
      enabled,
      preventDefault: true,
      ignoreEventWhen: (event) =>
        event.defaultPrevented ||
        // At the document listener, a shadow editor or dialog can be retargeted to its host.
        event
          .composedPath()
          .some(
            (node) =>
              node instanceof HTMLElement &&
              (node.isContentEditable ||
                node.matches(
                  'input, textarea, select, dialog, [role="dialog"], [role="alertdialog"]',
                )),
          ),
    },
  );
}
