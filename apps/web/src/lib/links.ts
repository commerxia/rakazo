import type { DeploymentLinkKey, DeploymentLinks } from "@rakazo/contracts";
import {
  DEPLOYMENT_LINKS_META,
  deploymentLinkOr,
  deploymentLinkOrHide,
  parseDeploymentLinksLenient,
} from "@rakazo/contracts";

/**
 * JEFA: the links the operator configured in `RAKAZO_LINKS_JSON`, delivered by the web server in
 * one meta tag so the first paint needs no extra request. A missing key keeps the stock Rakazo
 * link; "" hides a link where the UI can and falls back to the docs home where it cannot.
 */
let cached: { raw: string | null; links: DeploymentLinks } | undefined;

export function deploymentLinks(): DeploymentLinks {
  if (typeof document === "undefined") return {};
  const raw =
    document.querySelector(`meta[name="${DEPLOYMENT_LINKS_META}"]`)?.getAttribute("content") ??
    null;
  if (!cached || cached.raw !== raw) cached = { raw, links: parseDeploymentLinksLenient(raw) };
  return cached.links;
}

/** The configured link as given ("" when hidden), or null when the operator did not set it. */
export function link(key: DeploymentLinkKey): string | null {
  return deploymentLinks()[key] ?? null;
}

/** For a link that must show: configured, else the docs home when hidden, else the stock link. */
export function linkOr(key: DeploymentLinkKey, fallback: string): string {
  return deploymentLinkOr(deploymentLinks(), key, fallback);
}

/** For a link the UI can drop: null when the operator hid it with "". */
export function linkOrHide(key: DeploymentLinkKey, fallback: string): string | null {
  return deploymentLinkOrHide(deploymentLinks(), key, fallback);
}
