import { renderOgImage, OG_SIZE } from "@/lib/og-image";

export const alt = "OpenShip pricing — Server management, compute and email";
export const size = OG_SIZE;
export const contentType = "image/png";

export default function OgImage() {
  return renderOgImage({
    eyebrow: "Pricing",
    art: { object: "pricing" },
    layout: "reverse",
    title: "What do you want to do?",
    subtitle: "Bring your own VPS, deploy on OpenShip Cloud or set up email for your domain.",
  });
}
