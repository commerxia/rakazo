import type { SignInConnector } from "@rakazo/contracts";
import { MCP_OAUTH_CHANNEL } from "../integrations/mcp-oauth-channel";
import { createSpaceRpc, rpc } from "../query/rpc";
import { MCP_OAUTH_CALLBACK_PATH, signInNext } from "./sign-in-next";

/**
 * JEFA fork: where an SSO sign-in lands first. The page asks the server which connectors the
 * deployment wants signed in before the app opens (RAKAZO_CONNECT_ON_SIGNIN_ORIGINS) and sends
 * the person through the first one's OAuth, then on to where the sign-in was going.
 */
export const CONNECT_ON_SIGN_IN_PATH = "/sign-in/connect";

/** Enrollment installs the connectors after the sign-in returns; wait this long for them. */
export const CONNECT_ON_SIGN_IN_WAIT_MS = 10_000;
const POLL_MS = 1_000;

/** Where the callback page goes after a sign-in this landing started, keyed by its session. */
const RETURN_KEY_PREFIX = `${MCP_OAUTH_CHANNEL}:return:`;

const ONBOARDING_PATH = /^\/onboarding(?:\/[A-Za-z0-9_-]{1,64})?(?:\?[A-Za-z0-9_=&%.-]{0,200})?$/;

/** The in-app page the landing goes on to: only the sign-in's own destinations, else the app. */
export function connectOnSignInDestination(next: string | null): string {
  if (!next) return "/app";
  if (next === "/app" || ONBOARDING_PATH.test(next)) return next;
  return signInNext(next) ?? "/app";
}

/** The landing address an SSO sign-in returns to, carrying where it was going. */
export function connectOnSignInLanding(destination: string): string {
  return `${CONNECT_ON_SIGN_IN_PATH}?next=${encodeURIComponent(connectOnSignInDestination(destination))}`;
}

export type ConnectOnSignInDecision =
  | { kind: "continue" }
  | { kind: "connect"; connector: SignInConnector };

/**
 * Whether the person must sign in to a connector before the app opens. A deployment naming no
 * origin never waits; one whose connector is still being installed is asked again for a while.
 * Any failure to ask means the app opens as usual: the next sign-in catches it.
 */
export async function decideConnectOnSignIn(
  options: {
    signal?: AbortSignal;
    waitMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<ConnectOnSignInDecision> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, ms);
      }));
  const deadline = now() + (options.waitMs ?? CONNECT_ON_SIGN_IN_WAIT_MS);
  try {
    while (!options.signal?.aborted) {
      const found = await rpc.attention.signInConnectors();
      if (!found.configured) return { kind: "continue" };
      const connector = found.connectors[0];
      if (connector) return { kind: "connect", connector };
      if (!found.pending || now() >= deadline) return { kind: "continue" };
      await sleep(Math.min(POLL_MS, Math.max(0, deadline - now())));
    }
  } catch {
    // Opening the app matters more than the detour; the attention list still shows the connector.
  }
  return { kind: "continue" };
}

/**
 * Starts the connector's browser sign-in for this tab and returns the provider's page, or null
 * when the server already holds a grant or declined to start one. The callback page finishes
 * the sign-in in the connector's Space and returns to `destination`.
 */
export async function startConnectOnSignIn(
  connector: SignInConnector,
  destination: string,
): Promise<string | null> {
  const started = await createSpaceRpc(connector.spaceId).mcp.oauth.begin({
    serverId: connector.serverId,
    expectedEndpoint: connector.endpoint,
    redirectUri: `${window.location.origin}${MCP_OAUTH_CALLBACK_PATH}`,
  });
  if (started.status !== "authorization_required") return null;
  try {
    localStorage.setItem(`${MCP_OAUTH_CHANNEL}:${started.sessionId}`, connector.spaceId);
    localStorage.setItem(`${RETURN_KEY_PREFIX}${started.sessionId}`, destination);
  } catch {
    // Without storage the callback page finishes in the selected Space and returns to the app.
  }
  return started.authorizationUrl;
}

/** Where a finished sign-in this landing started goes on to, read once; null for any other sign-in. */
export function takeConnectOnSignInReturn(sessionId: string | null): string | null {
  if (!sessionId) return null;
  const key = `${RETURN_KEY_PREFIX}${sessionId}`;
  try {
    const stored = localStorage.getItem(key);
    if (stored === null) return null;
    localStorage.removeItem(key);
    return connectOnSignInDestination(stored);
  } catch {
    return null;
  }
}
