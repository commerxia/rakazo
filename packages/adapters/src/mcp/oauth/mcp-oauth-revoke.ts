import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { getLogger } from "@rakazo/logging";

/** A revocation that has not answered by then is given up; the new grant is already stored. */
const REVOKE_TIMEOUT_MS = 5_000;

/**
 * Authorization servers that rotate refresh tokens and detect reuse, but publish no
 * `revocation_endpoint`, keyed by issuer origin. A grant left live when a fresh sign-in replaces
 * it would otherwise stay valid until it expires.
 */
const KNOWN_REVOCATION_ENDPOINTS: Readonly<Record<string, string>> = {
  "https://www.hirejefa.com": "https://www.hirejefa.com/api/mcp/oauth/revoke",
};

/** Where the issuer takes back a token (RFC 7009): its metadata first, else a known address. */
export function revocationEndpoint(discovery: OAuthDiscoveryState | undefined): string | undefined {
  // The SDK's metadata type lists only the fields it reads; RFC 8414's revocation endpoint is extra.
  const advertised = (discovery?.authorizationServerMetadata as Record<string, unknown> | undefined)
    ?.revocation_endpoint;
  if (typeof advertised === "string" && URL.canParse(advertised)) {
    if (new URL(advertised).protocol === "https:") return advertised;
    return undefined;
  }
  const issuer = discovery?.authorizationServerUrl;
  if (!issuer || !URL.canParse(issuer)) return undefined;
  return KNOWN_REVOCATION_ENDPOINTS[new URL(issuer).origin];
}

/**
 * Revokes the refresh token of a grant a newer sign-in replaced, so only the stored grant stays
 * live (RFC 7009). A confidential client authenticates with Basic credentials; a public one names
 * itself in the body. Best effort: the outcome is logged by class, never thrown, and the token is
 * never logged.
 */
export async function revokeReplacedGrant(
  input: {
    serverId: string;
    refreshToken: string;
    discovery: OAuthDiscoveryState | undefined;
    client: OAuthClientInformationMixed | undefined;
  },
  fetchFn: typeof fetch,
): Promise<"revoked" | "skipped" | "failed"> {
  const endpoint = revocationEndpoint(input.discovery);
  const logger = getLogger();
  if (!endpoint || !input.client) {
    logger.info("mcp_oauth.revoke.skipped", {
      "mcp.server_id": input.serverId,
      reason: endpoint ? "no_client" : "no_endpoint",
    });
    return "skipped";
  }
  const body = new URLSearchParams({
    token: input.refreshToken,
    token_type_hint: "refresh_token",
  });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (input.client.client_secret) {
    const credentials = `${encodeURIComponent(input.client.client_id)}:${encodeURIComponent(input.client.client_secret)}`;
    headers.authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
  } else body.set("client_id", input.client.client_id);
  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) {
      logger.info("mcp_oauth.revoke.done", { "mcp.server_id": input.serverId });
      return "revoked";
    }
    logger.warn("mcp_oauth.revoke.refused", {
      "mcp.server_id": input.serverId,
      "http.status_code": response.status,
    });
    return "failed";
  } catch (error) {
    logger.warn("mcp_oauth.revoke.failed", {
      "mcp.server_id": input.serverId,
      "error.name": error instanceof Error ? error.name : typeof error,
    });
    return "failed";
  }
}
