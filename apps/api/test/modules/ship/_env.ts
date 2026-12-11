/** Ship config must be in the environment before config/env is first evaluated. */
import "../audit/_env";

process.env.OIDC_ISSUER ||= "https://auth.example.test/application/o/openship/";
process.env.SHIP_LOKI_URL ||= "http://loki.test:3100";
process.env.SHIP_AUTHENTIK_TOKEN ||= "ak-directory-token";
process.env.SHIP_APPS_REPO ||= "acme/ship-apps";
process.env.SHIP_APPS_PATH ||= "ship/apps";
