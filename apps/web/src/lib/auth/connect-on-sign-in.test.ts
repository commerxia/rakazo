// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectOnSignInDestination,
  connectOnSignInLanding,
  decideConnectOnSignIn,
  startConnectOnSignIn,
  takeConnectOnSignInReturn,
} from "./connect-on-sign-in";

const rpcMock = vi.hoisted(() => ({
  attention: { signInConnectors: vi.fn() },
  mcp: { oauth: { begin: vi.fn() } },
}));
vi.mock("../query/rpc", () => ({
  rpc: rpcMock,
  createSpaceRpc: vi.fn(() => rpcMock),
  selectedSpaceId: () => null,
}));

const jefa = {
  serverId: "server-jefa",
  spaceId: "space-1",
  name: "JEFA",
  endpoint: "https://www.hirejefa.com/api/mcp/agent",
};

beforeEach(() => {
  rpcMock.attention.signInConnectors.mockReset();
  rpcMock.mcp.oauth.begin.mockReset();
  localStorage.clear();
});

describe("decideConnectOnSignIn", () => {
  it("opens the app at once when the deployment names no origin", async () => {
    rpcMock.attention.signInConnectors.mockResolvedValue({
      configured: false,
      connectors: [],
      pending: false,
    });
    const sleep = vi.fn(async () => undefined);

    await expect(decideConnectOnSignIn({ sleep })).resolves.toEqual({ kind: "continue" });
    expect(rpcMock.attention.signInConnectors).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("takes no detour when the connector already holds a grant", async () => {
    rpcMock.attention.signInConnectors.mockResolvedValue({
      configured: true,
      connectors: [],
      pending: false,
    });

    await expect(decideConnectOnSignIn()).resolves.toEqual({ kind: "continue" });
    expect(rpcMock.mcp.oauth.begin).not.toHaveBeenCalled();
  });

  it("sends the person to the connector that has no grant", async () => {
    rpcMock.attention.signInConnectors.mockResolvedValue({
      configured: true,
      connectors: [jefa],
      pending: false,
    });

    await expect(decideConnectOnSignIn()).resolves.toEqual({ kind: "connect", connector: jefa });
  });

  it("waits for a connector enrollment is still installing, then gives up", async () => {
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
    });
    rpcMock.attention.signInConnectors
      .mockResolvedValueOnce({ configured: true, connectors: [], pending: true })
      .mockResolvedValueOnce({ configured: true, connectors: [], pending: true })
      .mockResolvedValueOnce({ configured: true, connectors: [jefa], pending: false });

    await expect(
      decideConnectOnSignIn({ sleep, now: () => clock, waitMs: 10_000 }),
    ).resolves.toEqual({ kind: "connect", connector: jefa });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 1_000);

    clock = 0;
    rpcMock.attention.signInConnectors.mockResolvedValue({
      configured: true,
      connectors: [],
      pending: true,
    });
    await expect(
      decideConnectOnSignIn({ sleep, now: () => clock, waitMs: 3_000 }),
    ).resolves.toEqual({ kind: "continue" });
    expect(clock).toBe(3_000);
  });

  it("opens the app when the server cannot be asked", async () => {
    rpcMock.attention.signInConnectors.mockRejectedValue(new Error("offline"));

    await expect(decideConnectOnSignIn()).resolves.toEqual({ kind: "continue" });
  });
});

describe("startConnectOnSignIn", () => {
  it("begins the connector's sign-in in its Space with this tab's callback and remembers the way back", async () => {
    rpcMock.mcp.oauth.begin.mockResolvedValue({
      status: "authorization_required",
      sessionId: "session-1",
      authorizationUrl: "https://www.hirejefa.com/api/mcp/oauth/authorize?state=session-1",
    });
    const { createSpaceRpc } = await import("../query/rpc");

    await expect(startConnectOnSignIn(jefa, "/onboarding")).resolves.toBe(
      "https://www.hirejefa.com/api/mcp/oauth/authorize?state=session-1",
    );
    expect(createSpaceRpc).toHaveBeenCalledWith("space-1");
    expect(rpcMock.mcp.oauth.begin).toHaveBeenCalledWith({
      serverId: "server-jefa",
      expectedEndpoint: jefa.endpoint,
      redirectUri: `${window.location.origin}/mcp/oauth/callback`,
    });
    expect(localStorage.getItem("rakazo-mcp-oauth:session-1")).toBe("space-1");
    expect(takeConnectOnSignInReturn("session-1")).toBe("/onboarding");
    // Read once: a second callback for the same session goes to the app as usual.
    expect(takeConnectOnSignInReturn("session-1")).toBeNull();
  });

  it("returns nothing when the server needs no sign-in", async () => {
    rpcMock.mcp.oauth.begin.mockResolvedValue({ status: "already_connected" });

    await expect(startConnectOnSignIn(jefa, "/app")).resolves.toBeNull();
    expect(takeConnectOnSignInReturn("session-1")).toBeNull();
  });
});

describe("destinations", () => {
  it("keeps the sign-in's own destinations and nothing off the app", () => {
    expect(connectOnSignInDestination(null)).toBe("/app");
    expect(connectOnSignInDestination("/app")).toBe("/app");
    expect(connectOnSignInDestination("/onboarding")).toBe("/onboarding");
    expect(connectOnSignInDestination("/onboarding?plans=team")).toBe("/onboarding?plans=team");
    expect(connectOnSignInDestination("/invite/abc123")).toBe("/invite/abc123");
    expect(connectOnSignInDestination("https://evil.example/")).toBe("/app");
    expect(connectOnSignInDestination("//evil.example")).toBe("/app");
    expect(connectOnSignInLanding("/onboarding")).toBe("/sign-in/connect?next=%2Fonboarding");
    expect(connectOnSignInLanding("https://evil.example/")).toBe("/sign-in/connect?next=%2Fapp");
  });

  it("ignores a stored return it cannot trust", () => {
    localStorage.setItem("rakazo-mcp-oauth:return:session-2", "https://evil.example/");
    expect(takeConnectOnSignInReturn("session-2")).toBe("/app");
    expect(takeConnectOnSignInReturn(null)).toBeNull();
  });
});
