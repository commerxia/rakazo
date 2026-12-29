import { describe, expect, it, vi } from "vitest";
import { revocationEndpoint, revokeReplacedGrant } from "./mcp-oauth-revoke.js";

const jefa = {
  authorizationServerUrl: "https://www.hirejefa.com/",
  authorizationServerMetadata: {
    issuer: "https://www.hirejefa.com",
    authorization_endpoint: "https://www.hirejefa.com/api/mcp/oauth/authorize",
    token_endpoint: "https://www.hirejefa.com/api/mcp/oauth/token",
    response_types_supported: ["code"],
  },
};

describe("revocationEndpoint", () => {
  it("prefers the endpoint the issuer advertises", () => {
    expect(
      revocationEndpoint({
        ...jefa,
        authorizationServerMetadata: {
          ...jefa.authorizationServerMetadata,
          revocation_endpoint: "https://www.hirejefa.com/api/mcp/oauth/revocation",
        },
      }),
    ).toBe("https://www.hirejefa.com/api/mcp/oauth/revocation");
  });

  it("knows JEFA's endpoint when its metadata omits it, and nothing for other issuers", () => {
    expect(revocationEndpoint(jefa)).toBe("https://www.hirejefa.com/api/mcp/oauth/revoke");
    expect(
      revocationEndpoint({ authorizationServerUrl: "https://issuer.example/", ...{} }),
    ).toBeUndefined();
    expect(revocationEndpoint(undefined)).toBeUndefined();
  });

  it("refuses a cleartext endpoint", () => {
    expect(
      revocationEndpoint({
        ...jefa,
        authorizationServerMetadata: {
          ...jefa.authorizationServerMetadata,
          revocation_endpoint: "http://www.hirejefa.com/api/mcp/oauth/revoke",
        },
      }),
    ).toBeUndefined();
  });
});

describe("revokeReplacedGrant", () => {
  it("posts the old refresh token with the confidential client's Basic credentials", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));

    const outcome = await revokeReplacedGrant(
      {
        serverId: "server-1",
        refreshToken: "old-refresh",
        discovery: jefa,
        client: { client_id: "jefa-client", client_secret: "jefa-secret-123" },
      },
      fetchFn as unknown as typeof fetch,
    );

    expect(outcome).toBe("revoked");
    expect(fetchFn).toHaveBeenCalledOnce();
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://www.hirejefa.com/api/mcp/oauth/revoke");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from("jefa-client:jefa-secret-123").toString("base64")}`,
    );
    const body = init.body as URLSearchParams;
    expect(body.get("token")).toBe("old-refresh");
    expect(body.get("token_type_hint")).toBe("refresh_token");
    expect(body.has("client_id")).toBe(false);
  });

  it("names a public client in the body", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));

    await revokeReplacedGrant(
      {
        serverId: "server-1",
        refreshToken: "old-refresh",
        discovery: jefa,
        client: { client_id: "public-client" },
      },
      fetchFn as unknown as typeof fetch,
    );

    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    expect((init.body as URLSearchParams).get("client_id")).toBe("public-client");
  });

  it("skips an issuer without an endpoint and survives a refused or failed request", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
    expect(
      await revokeReplacedGrant(
        {
          serverId: "server-1",
          refreshToken: "old",
          discovery: { authorizationServerUrl: "https://issuer.example/" },
          client: { client_id: "c" },
        },
        fetchFn as unknown as typeof fetch,
      ),
    ).toBe("skipped");
    expect(fetchFn).not.toHaveBeenCalled();

    const refused = vi.fn(async () => new Response("nope", { status: 401 }));
    expect(
      await revokeReplacedGrant(
        { serverId: "server-1", refreshToken: "old", discovery: jefa, client: { client_id: "c" } },
        refused as unknown as typeof fetch,
      ),
    ).toBe("failed");

    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(
      await revokeReplacedGrant(
        { serverId: "server-1", refreshToken: "old", discovery: jefa, client: { client_id: "c" } },
        down as unknown as typeof fetch,
      ),
    ).toBe("failed");
  });
});
