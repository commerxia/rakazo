import { ORPCError } from "@orpc/server";
import { previewPluginInstall } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import { assertMcpRemoteEndpoint } from "../integrations/mcp-servers.js";
import { installPlugin } from "../integrations/plugin-installs.js";
import type { RouterDeps } from "../router.js";

export type DefaultPluginDeps = Pick<
  RouterDeps,
  "prisma" | "secrets" | "pluginRepoFetcher" | "remoteConnectors"
> & { env: Pick<RouterDeps["env"], "defaultPlugins" | "mcpAllowPrivateEndpoint"> };

type DefaultPluginsOutcome = {
  /** Sources installed now. */
  installed: string[];
  /** Sources the person already had; one install covers all of their spaces. */
  skipped: string[];
  /** Sources that could not be read or reached; the person can add them by hand. */
  failed: string[];
};

/**
 * JEFA fork: `RAKAZO_DEFAULT_PLUGINS` lists plugin sources (public GitHub URLs) every person
 * gets, so the agency's connectors are there before the first bot speaks. Installs are per
 * person and cover all of their spaces. Runs at first login, after enrollment into the
 * organization's shared Spaces, and from the `install-default-plugins` CLI. Failures are
 * logged, never thrown. Call it as the actor's tenant.
 */
export async function installDefaultPlugins(
  deps: DefaultPluginDeps,
  actor: Actor,
  signal?: AbortSignal,
): Promise<DefaultPluginsOutcome> {
  const outcome: DefaultPluginsOutcome = { installed: [], skipped: [], failed: [] };
  for (const source of deps.env.defaultPlugins ?? []) {
    try {
      const preview = await previewPluginInstall({
        source,
        signal,
        fetcher: deps.pluginRepoFetcher,
        previewOnly: true,
      });
      for (const server of preview.mcpServers) await assertMcpRemoteEndpoint(server.endpoint, deps);
      await installPlugin(
        {
          prisma: deps.prisma,
          secrets: deps.secrets,
          fetcher: deps.pluginRepoFetcher,
          assertEndpoint: (endpoint) => assertMcpRemoteEndpoint(endpoint, deps),
        },
        actor,
        { source, name: preview.name, config: {}, pluginDigest: preview.digest },
        signal,
      );
      outcome.installed.push(source);
    } catch (error) {
      // Already installed (CONFLICT) or unreachable: the caller goes on; the person can add it by hand.
      if (error instanceof ORPCError && error.code === "CONFLICT") {
        outcome.skipped.push(source);
        continue;
      }
      outcome.failed.push(source);
      getLogger().warn("default_plugins.install_failed", {
        source,
        "user.id": actor.userId,
        "space.id": actor.spaceId,
        "error.message": error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcome;
}
