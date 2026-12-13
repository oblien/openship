import { repos } from "@repo/db";

// The name reserves the upload target. An import also follows its stable
// script ID across a rename, even before the next project refresh.
export async function workerInventoryOwner(org: string, account: string) {
  const owners = await repos.project.workerOwners(org, account);
  const imports = new Map<string, string>();
  for (const claims of owners.values()) {
    for (const claim of claims) {
      if (claim.scriptId) imports.set(claim.scriptId, claim.id);
    }
  }
  return ({ id, name }: { id: string; name: string }) => {
    const claims = owners.get(name) ?? [];
    // Open the import on conflicts so the operator can unlink it.
    const imported = imports.get(id) ?? claims.find(row => row.kind === "import")?.id;
    const projectId = imported ?? claims[0]?.id;
    if (!projectId) return;
    const conflict = claims.some(row => row.id !== projectId);
    const ownership: "conflict" | "import" | "git" = conflict ? "conflict" : imported ? "import" : "git";
    return { projectId, ownership } as const;
  };
}
