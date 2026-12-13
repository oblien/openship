import { cloudflareInventory } from "@repo/adapters/compute";
import { ConflictError } from "@repo/core";
import { repos } from "@repo/db";

export type WorkerLinkCheck = "create" | { projectId: string };

function importedScripts(owners: Awaited<ReturnType<typeof repos.project.workerOwners>>) {
  const imports = new Map<string, string>();
  for (const claims of owners.values()) {
    for (const claim of claims) {
      if (claim.scriptId) imports.set(claim.scriptId, claim.id);
    }
  }
  return imports;
}

// The name reserves the upload target. An import also follows its stable
// script ID across a rename, even before the next project refresh.
export async function workerInventoryOwner(org: string, account: string) {
  const owners = await repos.project.workerOwners(org, account);
  const imports = importedScripts(owners);
  return ({ id, name }: { id: string; name: string }) => {
    const claims = owners.get(name) ?? [];
    // Open the import on conflicts so the operator can unlink it.
    const imported = imports.get(id) ?? claims.find((row) => row.kind === "import")?.id;
    const projectId = imported ?? claims[0]?.id;
    if (!projectId) return;
    const conflict = claims.some((row) => row.id !== projectId);
    const ownership: "conflict" | "import" | "git" = conflict
      ? "conflict"
      : imported
        ? "import"
        : "git";
    return { projectId, ownership } as const;
  };
}

// Direct API clients can skip the picker. Check the live ID only for
// linked names in accounts with imports, keeping generated sites local.
export async function assertWorkerLink(
  org: string,
  account: string,
  token: string,
  name: string,
  project?: string,
) {
  const owners = await repos.project.assertWorkerAvailable(
    org,
    account,
    name,
    project ? { id: project, kind: "git" } : undefined,
  );
  const imports = importedScripts(owners);
  if (!imports.size) return;
  const { items } = await cloudflareInventory(account, token, { kind: "Worker" });
  const script = items.find((item) => item.name === name);
  if (!script || imports.has(script.id))
    throw new ConflictError("Refresh the Worker inventory and unlink any existing import first.");
}
