import type { CloudflareInventory } from "@repo/contracts";

type Worker = Pick<CloudflareInventory["items"][number], "managed" | "ownership">;

export function workerOwnerLabel(
  worker: Worker,
  copy: { gitOwner: string; importOwner: string; ownerConflict: string },
) {
  switch (worker.ownership) {
    case "git":
      return copy.gitOwner;
    case "import":
      return copy.importOwner;
    case "conflict":
      return copy.ownerConflict;
    default:
      return worker.managed ? "OpenShip" : undefined;
  }
}
