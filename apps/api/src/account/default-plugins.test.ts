import type { SecretStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, expect, it, vi } from "vitest";
import { installDefaultPlugins } from "./default-plugins.js";

const actor: Actor = {
  spaceId: "space-shared",
  userId: "user-new",
  email: "new@example.test",
  isDeploymentOwner: false,
};
const fresh = "https://github.com/example/fresh";
const owned = "https://github.com/example/owned";
const broken = "https://github.com/example/broken";

// Skills only: a connector would make the endpoint check resolve a hostname.
const fetcher = async (ref: { gitUrl: string }) => {
  if (ref.gitUrl === broken) throw new Error("repository not found");
  return {
    resolvedSha: "a".repeat(40),
    files: [
      { path: ".grok-plugin/plugin.json", content: JSON.stringify({ name: "example-plugin" }) },
      {
        path: "skills/example/SKILL.md",
        content: "---\nname: example-skill\ndescription: Example skill\n---\n\nUse the tools.\n",
      },
    ],
  };
};

function setup() {
  const prisma = {
    spacePolicy: { findUnique: async () => null, findMany: async () => [] },
    space: {
      findUnique: vi.fn(async () => null),
      findUniqueOrThrow: async () => ({
        organization: { allowPersonalPlugins: true, allowPersonalMcp: true },
      }),
    },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([{ bypass: null }]),
    capabilityInstall: {
      // The person already has `owned` in another of their spaces.
      findFirst: vi.fn(async ({ where }: { where: { source: string } }) =>
        where.source === owned ? { id: "install-owned" } : null,
      ),
      create: vi.fn(async ({ data }) => ({ ...data, id: "install-test", createdAt: new Date(0) })),
    },
    agentSkill: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(async ({ data }) => ({ ...data, id: "skill-test" })),
    },
    agentSkillSpace: { createMany: vi.fn() },
    mcpServer: { create: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    secret: { create: vi.fn(), count: vi.fn().mockResolvedValue(1) },
    botSecret: { count: vi.fn().mockResolvedValue(0) },
    vaultCredential: { count: vi.fn().mockResolvedValue(0) },
    integrationProviderConfig: { count: vi.fn().mockResolvedValue(0) },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (run) => run(prisma));
  return {
    prisma,
    deps: {
      prisma: prisma as never,
      secrets: { put: vi.fn(), delete: vi.fn() } as unknown as SecretStore,
      pluginRepoFetcher: fetcher,
      remoteConnectors: undefined,
      env: { defaultPlugins: [fresh, owned, broken] },
    },
  };
}

afterEach(() => {
  installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));
});

it("installs each default plugin the person lacks and goes on past the rest", async () => {
  const sink = createTestSink();
  installLogger(createLogger({ service: "rakazo-api", level: "debug", sinks: [sink] }));
  const { deps, prisma } = setup();

  const outcome = await installDefaultPlugins(deps, actor);

  expect(outcome).toEqual({ installed: [fresh], skipped: [owned], failed: [broken] });
  expect(prisma.capabilityInstall.create).toHaveBeenCalledTimes(1);
  expect(prisma.capabilityInstall.create.mock.calls[0]?.[0].data).toMatchObject({
    userId: actor.userId,
    spaceId: actor.spaceId,
    allSpaces: true,
    kind: "plugin",
    source: fresh,
  });
  expect(sink.events.filter((event) => event.level === "warn")).toMatchObject([
    { message: "default_plugins.install_failed", source: broken, "space.id": actor.spaceId },
  ]);
});

it("does nothing when no default plugins are configured", async () => {
  const { deps, prisma } = setup();
  const outcome = await installDefaultPlugins({ ...deps, env: {} }, actor);
  expect(outcome).toEqual({ installed: [], skipped: [], failed: [] });
  expect(prisma.$transaction).not.toHaveBeenCalled();
});
