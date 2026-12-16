export function requestsOpenshipRunner(labels: string[]) {
  const normalized = labels.map((label) => label.toLowerCase());
  // Plain ubuntu-latest/macOS labels belong to GitHub-hosted runners. Only an
  // explicit routing choice may allocate customer infrastructure or spend funds.
  return normalized.includes("self-hosted") && normalized.includes("openship");
}
