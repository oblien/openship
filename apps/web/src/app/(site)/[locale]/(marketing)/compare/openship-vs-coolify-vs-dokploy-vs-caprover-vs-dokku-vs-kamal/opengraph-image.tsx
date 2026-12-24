import { OG_SIZE, renderOgImage } from "@/lib/og-image";
import { sectionCards } from "@/lib/share-cards";
import { SELF_HOSTED_TITLE, SELF_HOSTED_TOOLS } from "@/lib/self-hosted-comparison";

export const alt = SELF_HOSTED_TITLE;
export const size = OG_SIZE;
export const contentType = "image/png";

export default function OgImage() {
  return renderOgImage({
    ...sectionCards.compare,
    title: "Self-hosted deployment platforms",
    subtitle: SELF_HOSTED_TOOLS.join(" · "),
  });
}
