/**
 * JEFA fork: the links a deployment shows instead of Rakazo's own sites, from one JSON object in
 * `RAKAZO_LINKS_JSON`. The API, the web server and the bots' prompts all read it through here, and
 * the web server hands it to the browser in one meta tag. A key left out keeps the stock Rakazo
 * link; a key set to "" hides the link where the UI can, and falls back to `docs` where it cannot.
 */
export const DEPLOYMENT_LINK_KEYS = [
  "docs",
  "docsAccounts",
  "docsMeetings",
  "docsIntegrations",
  "docsPermissions",
  "docsTools",
  "docsTroubleshooting",
  "docsSelfHost",
  "docsBotApi",
  "docsBuildPlugin",
  "support",
  "privacy",
  "changelog",
  "feedback",
  "community",
  "pluginsSubmit",
  "integrationsPage",
  "appIos",
  "appAndroid",
  "appApk",
  "downloadMac",
  "downloadWindows",
  "downloadLinux",
  "emailHeaderImage",
] as const;

export type DeploymentLinkKey = (typeof DEPLOYMENT_LINK_KEYS)[number];
export type DeploymentLinks = Partial<Record<DeploymentLinkKey, string>>;

/** The meta tag the web server writes the JSON into, attribute-escaped. */
export const DEPLOYMENT_LINKS_META = "rakazo-links";
export const DEPLOYMENT_LINKS_ENV = "RAKAZO_LINKS_JSON";

export function isDeploymentLinkKey(key: string): key is DeploymentLinkKey {
  return (DEPLOYMENT_LINK_KEYS as readonly string[]).includes(key);
}

/** Only https: links, mailto: for `support`, or "" to hide; anything else could run script or leak. */
export function deploymentLinkAllowed(key: DeploymentLinkKey, value: string): boolean {
  if (value === "") return true;
  if (/^https:\/\/\S+$/.test(value)) return true;
  return key === "support" && /^mailto:\S+@\S+$/.test(value);
}

/**
 * Parses `RAKAZO_LINKS_JSON`, refusing anything that is not an object of known keys with allowed
 * values, so a typo in the deployment's settings is a startup error rather than a dead link.
 */
export function parseDeploymentLinks(raw: string | undefined): DeploymentLinks {
  const text = raw?.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${DEPLOYMENT_LINKS_ENV} must be a JSON object such as {"docs":"https://..."}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${DEPLOYMENT_LINKS_ENV} must be a JSON object such as {"docs":"https://..."}`);
  }
  const links: DeploymentLinks = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isDeploymentLinkKey(key)) {
      throw new Error(
        `${DEPLOYMENT_LINKS_ENV}: unknown key "${key}"; known keys are ${DEPLOYMENT_LINK_KEYS.join(", ")}`,
      );
    }
    if (typeof value !== "string") {
      throw new Error(`${DEPLOYMENT_LINKS_ENV}: "${key}" must be a string`);
    }
    const trimmed = value.trim();
    if (!deploymentLinkAllowed(key, trimmed)) {
      throw new Error(
        `${DEPLOYMENT_LINKS_ENV}: "${key}" must be an https: URL${key === "support" ? ", a mailto: address" : ""} or "" to hide it`,
      );
    }
    links[key] = trimmed;
  }
  return links;
}

/** The browser's lenient reading of the meta tag: a bad entry is dropped, never thrown on. */
export function parseDeploymentLinksLenient(raw: string | null | undefined): DeploymentLinks {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const links: DeploymentLinks = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isDeploymentLinkKey(key) || typeof value !== "string") continue;
    const trimmed = value.trim();
    if (deploymentLinkAllowed(key, trimmed)) links[key] = trimmed;
  }
  return links;
}

/** The deployment's links as a process reads them from its environment. */
export function deploymentLinksFromEnv(source: { RAKAZO_LINKS_JSON?: string }): DeploymentLinks {
  return parseDeploymentLinks(source.RAKAZO_LINKS_JSON);
}

/**
 * The link to show where one must be shown: the configured one, the docs home when the operator
 * hid this key, or the stock Rakazo link when the key is unset.
 */
export function deploymentLinkOr(
  links: DeploymentLinks,
  key: DeploymentLinkKey,
  fallback: string,
): string {
  const value = links[key];
  if (value === undefined) return fallback;
  if (value !== "") return value;
  return links.docs || fallback;
}

/** The link to show where the UI can drop it: null when the operator hid this key with "". */
export function deploymentLinkOrHide(
  links: DeploymentLinks,
  key: DeploymentLinkKey,
  fallback: string,
): string | null {
  const value = links[key];
  if (value === undefined) return fallback;
  return value === "" ? null : value;
}
