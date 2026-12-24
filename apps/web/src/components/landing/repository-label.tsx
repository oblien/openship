import { PUBLIC_GIT_PROVIDERS } from "@repo/core";
import { AppLogo } from "@repo/ui/app-logo";

/** The same example repository follows the deployment into each cloud diagram. */
export function RepositoryLabel() {
  return (
    <span className="repo-label" dir="ltr">
      <span className="repo-marks">
        {PUBLIC_GIT_PROVIDERS.map(({ id, name }) => (
          <span key={id} data-provider={id} role="img" aria-label={name} title={name}>
            <AppLogo slug={id} invertOnDark={false} className="size-full" />
          </span>
        ))}
      </span>
      <span>
        acme/<strong>storefront</strong>
      </span>
    </span>
  );
}
