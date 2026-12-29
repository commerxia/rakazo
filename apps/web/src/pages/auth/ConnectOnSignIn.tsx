import { Trans } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { LoadingState } from "../../components/ai/primitives";
import {
  connectOnSignInDestination,
  decideConnectOnSignIn,
  startConnectOnSignIn,
} from "../../lib/auth/connect-on-sign-in";
import { connectMcpOauth } from "../../lib/integrations/mcp-connect";
import { desktopBridge } from "../../lib/platform/desktop";

/**
 * JEFA fork: the first page after an SSO sign-in. When the deployment wants a connector signed
 * in before the app opens and this person's holds no grant, the tab goes to the provider's
 * consent page once; the OAuth callback then opens the app. Otherwise the app opens at once.
 */
export function ConnectOnSignInPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const destination = connectOnSignInDestination(params.get("next"));
  const [connecting, setConnecting] = useState<string | null>(null);
  const started = useRef(false);
  useEffect(() => {
    // One sign-in session per landing, even when the effect runs twice in development.
    if (started.current) return;
    started.current = true;
    const controller = new AbortController();
    const open = () => navigate(destination, { replace: true });
    const run = async () => {
      const decision = await decideConnectOnSignIn({ signal: controller.signal });
      if (controller.signal.aborted) return;
      if (decision.kind === "continue") return open();
      setConnecting(decision.connector.name);
      // The desktop shell signs in through its own window and comes back here.
      if (desktopBridge()) {
        await connectMcpOauth(decision.connector.serverId, decision.connector.spaceId, undefined, {
          signal: controller.signal,
        }).catch(() => undefined);
        return open();
      }
      const authorizationUrl = await startConnectOnSignIn(decision.connector, destination);
      if (controller.signal.aborted) return;
      if (!authorizationUrl) return open();
      window.location.assign(authorizationUrl);
    };
    void run().catch(() => {
      if (!controller.signal.aborted) open();
    });
    return () => controller.abort();
  }, [destination, navigate]);
  return (
    <div className="grid min-h-screen place-items-center bg-background p-6 text-center">
      <div className="flex flex-col items-center gap-4">
        <LoadingState />
        <div className="text-heading3 text-foreground">
          {connecting ? (
            <Trans>Connecting {connecting}…</Trans>
          ) : (
            <Trans>Getting your workspace ready…</Trans>
          )}
        </div>
        {connecting ? (
          <>
            <p className="max-w-md text-body text-muted-foreground">
              <Trans>Your tools need one sign-in. You will be back here in a moment.</Trans>
            </p>
            <Button
              type="button"
              variant="ghost"
              onClick={() => navigate(destination, { replace: true })}
            >
              <Trans>Skip for now</Trans>
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}
