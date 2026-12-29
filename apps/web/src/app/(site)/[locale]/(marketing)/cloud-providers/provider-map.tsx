import Image from "next/image";
import { ServiceBranches } from "@/components/landing/service-branches";
import { Link } from "@/i18n/Link";
import { getCopy } from "@/i18n/copy-server";
import { PROVIDER_DIRECTORY } from "@/lib/cloud-providers";

export async function ProviderMap({ current }: { current?: string }) {
  const copy = await getCopy();
  return (
    <nav className="provider-map" aria-label={copy("Cloud providers")}>
      {current ? (
        <h2>{copy("Explore cloud providers")}</h2>
      ) : (
        <>
          <span className="provider-hub" aria-hidden="true" />
          <ServiceBranches count={PROVIDER_DIRECTORY.length} />
        </>
      )}
      <ul>
        {PROVIDER_DIRECTORY.map(({ id, shortName, logo, href }) => (
          <li key={id}>
            <Link
              href={current ? href : `#${id}`}
              data-provider={id}
              aria-current={current === id ? "page" : undefined}
            >
              <span>
                <Image src={logo} alt="" width={52} height={52} unoptimized />
              </span>
              <bdi>{shortName}</bdi>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
