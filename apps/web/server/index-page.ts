import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { DeploymentLinks } from "@rakazo/contracts/deployment-links";
import { DEPLOYMENT_LINKS_META } from "@rakazo/contracts/deployment-links";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The address link crawlers reach the app at, from `RAKAZO_HOST`. A loopback host has none,
 * since no crawler can reach it, and a public host is served over TLS.
 */
export function publicOrigin(host: string | undefined): string | undefined {
  if (!host) return undefined;
  const url = new URL(`https://${host}`);
  return LOOPBACK_HOSTS.has(url.hostname) ? undefined : url.origin;
}

/** Link previews ignore a relative image, so the page names its preview image in full. */
export function withAbsoluteSocialImage(html: string, origin: string): string {
  return html.replaceAll('content="/og-image.png"', `content="${origin}/og-image.png"`);
}

/**
 * The built page, rewritten once, for `vite preview`. Runs after Vite's SPA fallback has
 * rewritten the request to `/index.html`, so it answers exactly the requests that get the app.
 */
export function indexPageMiddleware(outDir: string, rewrite: (html: string) => string) {
  const html = rewrite(readFileSync(path.join(outDir, "index.html"), "utf8"));
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.url?.split("?", 1)[0] !== "/index.html" || req.headers["sec-fetch-dest"] === "script") {
      return next();
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-cache");
    res.end(req.method === "HEAD" ? undefined : html);
  };
}

/** JEFA fork: the product name people see (tab title, share cards, home-screen name, catalogs), from RAKAZO_PRODUCT_NAME. */
export const PRODUCT_NAME_META = "rakazo-product-name";
/** JEFA: UI switches the operator sets on the server, read by the client from one meta tag. */
export const UI_FLAGS_META = "rakazo-ui-flags";
export const RATE_PROMPT_META = "rakazo-rate-prompt-url";

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function withProductName(html: string, name: string): string {
  const escaped = escapeAttr(name.trim());
  if (!escaped) return html;
  return html
    .replace(/<title>Rakazo<\/title>/, `<title>${escaped}</title>`)
    .replace(/content="([^"]*)"/g, (match, value: string) =>
      value.includes("Rakazo") ? `content="${value.replaceAll("Rakazo", escaped)}"` : match,
    )
    .replace("</head>", `  <meta name="${PRODUCT_NAME_META}" content="${escaped}" />\n  </head>`);
}

export function withUiFlags(html: string, flags: readonly string[]): string {
  const value = escapeAttr(
    flags
      .map((flag) => flag.trim())
      .filter(Boolean)
      .join(" "),
  );
  if (!value) return html;
  return html.replace(
    "</head>",
    `  <meta name="${UI_FLAGS_META}" content="${value}" />\n  </head>`,
  );
}

export function withRatePromptUrl(html: string, url: string): string {
  const value = escapeAttr(url.trim());
  if (!/^https:\/\//.test(value)) return html;
  return html.replace(
    "</head>",
    `  <meta name="${RATE_PROMPT_META}" content="${value}" />\n  </head>`,
  );
}

/** JEFA: the deployment's links (RAKAZO_LINKS_JSON) as one JSON meta tag, read by `lib/links.ts`. */
export function withDeploymentLinks(html: string, links: DeploymentLinks): string {
  if (Object.keys(links).length === 0) return html;
  const value = escapeAttr(JSON.stringify(links));
  return html.replace(
    "</head>",
    `  <meta name="${DEPLOYMENT_LINKS_META}" content="${value}" />\n  </head>`,
  );
}

/** Serves the built web manifest with the product name applied, so the home-screen icon carries it. */
export function manifestMiddleware(outDir: string, name: string) {
  let body: string | null = null;
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.url?.split("?", 1)[0] !== "/site.webmanifest") return next();
    if (body === null) {
      try {
        const manifest = JSON.parse(readFileSync(path.join(outDir, "site.webmanifest"), "utf8"));
        manifest.name = name;
        manifest.short_name = name;
        body = JSON.stringify(manifest, null, 2);
      } catch {
        return next();
      }
    }
    res.setHeader("content-type", "application/manifest+json; charset=utf-8");
    res.setHeader("cache-control", "no-cache");
    res.end(req.method === "HEAD" ? undefined : body);
  };
}
