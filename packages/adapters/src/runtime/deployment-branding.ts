import type { DeploymentLinks } from "@rakazo/contracts";
import { parseDeploymentLinks } from "@rakazo/contracts";

/**
 * JEFA fork: how a deployment presents itself to its bots: the product name (RAKAZO_PRODUCT_NAME)
 * and the links it shows instead of Rakazo's sites (RAKAZO_LINKS_JSON). Prompts read it at
 * assembly time, so the worker and the API agree without threading it through every call.
 */
export interface DeploymentBranding {
  productName: string;
  /** An operator named the product; stock Rakazo wording no longer fits. */
  renamed: boolean;
  links: DeploymentLinks;
}

export const STOCK_BRANDING: DeploymentBranding = {
  productName: "Rakazo",
  renamed: false,
  links: {},
};

let cache: { name: string | undefined; json: string | undefined; branding: DeploymentBranding };

/** A malformed links value is ignored here: the API refused it at startup with the reason. */
export function deploymentBranding(source: NodeJS.ProcessEnv = process.env): DeploymentBranding {
  const name = source.RAKAZO_PRODUCT_NAME;
  const json = source.RAKAZO_LINKS_JSON;
  if (cache && cache.name === name && cache.json === json) return cache.branding;
  let links: DeploymentLinks = {};
  try {
    links = parseDeploymentLinks(json);
  } catch {
    links = {};
  }
  const productName = name?.trim() || STOCK_BRANDING.productName;
  const branding: DeploymentBranding =
    productName === STOCK_BRANDING.productName && Object.keys(links).length === 0
      ? STOCK_BRANDING
      : { productName, renamed: productName !== STOCK_BRANDING.productName, links };
  cache = { name, json, branding };
  return branding;
}
