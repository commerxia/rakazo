import type { Actor } from "@rakazo/contracts";
import { AttentionListOutputSchema, SignInConnectorsOutputSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { currentDbContext } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { AttentionDeps } from "./attention.js";
import { listAttention, listSignInConnectors } from "./attention.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "member@example.test",
  isDeploymentOwner: false,
};

const scout = { id: "bot-scout", name: "Scout", color: "#F97316", avatarSet: "organic" };
const clerk = { id: "bot-clerk", name: "Clerk", color: "#2563EB", avatarSet: "graphic" };

const messages = [
  {
    id: "msg-question",
    runId: "run-question",
    createdAt: new Date("2026-12-24T10:00:00.000Z"),
    blocks: [
      {
        kind: "ask",
        text: "Which plan?",
        actions: [
          { id: "choice-1", label: "Basic" },
          { id: "choice-2", label: "Pro" },
        ],
      },
    ],
  },
  {
    id: "msg-approval",
    runId: "run-approval",
    createdAt: new Date("2026-12-24T11:00:00.000Z"),
    blocks: [
      {
        kind: "ask",
        text: "Send this email?",
        detail: "To: someone@example.test",
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      },
    ],
  },
];

/** A prisma whose reads answer for whichever Space the surrounding tenant context names. */
function fakePrisma() {
  const spaceOf = () => {
    const context = currentDbContext();
    return context?.kind === "tenant" ? context.spaceId : undefined;
  };
  const runWheres: Array<{ space: string | undefined; where: Record<string, unknown> }> = [];
  const memberWheres: Array<Record<string, unknown>> = [];
  const prisma = {
    spaceMember: {
      findUnique: vi.fn(async () => ({ organizationId: "org-1", member: { role: "member" } })),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        memberWheres.push(where);
        return [
          { spaceId: "space-1", role: "owner", space: { name: "Home" } },
          { spaceId: "space-2", role: "member", space: { name: "Team" } },
        ];
      }),
    },
    run: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const space = spaceOf();
        runWheres.push({ space, where });
        if (space === "space-1")
          return [
            {
              id: "run-question",
              botId: scout.id,
              threadId: "thread-scout",
              status: "waiting_input",
              updatedAt: new Date("2026-12-24T10:00:00.000Z"),
              bot: scout,
              thread: { groupId: null },
            },
          ];
        if (space === "space-2")
          return [
            {
              id: "run-approval",
              botId: clerk.id,
              threadId: "thread-group",
              status: "waiting_input",
              updatedAt: new Date("2026-12-24T11:00:00.000Z"),
              bot: clerk,
              thread: { groupId: "group-1" },
            },
          ];
        return [];
      }),
    },
    $queryRaw: vi.fn(async () =>
      spaceOf() === "space-1" ? [{ id: "msg-question" }] : [{ id: "msg-approval" }],
    ),
    message: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        messages
          .filter((message) => where.id.in.includes(message.id))
          .map((message) => ({ ...message, seq: 1 })),
      ),
    },
    mcpServer: {
      findMany: vi.fn(async () =>
        spaceOf() === "space-2"
          ? [
              {
                id: "server-1",
                name: "Linear",
                endpoint: "https://mcp.linear.example/sse",
                secretId: "secret-1",
                updatedAt: new Date("2026-12-23T09:00:00.000Z"),
              },
            ]
          : [],
      ),
    },
    secret: {
      findMany: vi.fn(async () => [{ id: "secret-1", ciphertext: "sealed" }]),
    },
    routine: {
      findMany: vi.fn(async () =>
        spaceOf() === "space-1"
          ? [
              {
                id: "routine-1",
                name: "Morning digest",
                failurePausedAt: new Date("2026-12-22T08:00:00.000Z"),
                updatedAt: new Date("2026-12-22T08:00:00.000Z"),
                bot: scout,
              },
            ]
          : [],
      ),
    },
    meetingSession: {
      findMany: vi.fn(async () =>
        spaceOf() === "space-2"
          ? [
              {
                id: "meeting-1",
                platform: "zoom",
                requestedAt: new Date("2026-12-24T11:30:00.000Z"),
                createdAt: new Date("2026-12-24T11:29:00.000Z"),
                bot: clerk,
              },
            ]
          : [],
      ),
    },
  };
  return { prisma: prisma as unknown as PrismaClient, runWheres, memberWheres };
}

function deps(prisma: PrismaClient, status: "connected" | "reconnect" = "reconnect") {
  return {
    prisma,
    mcpOAuth: { summaryForCiphertext: vi.fn(async () => ({ status })) },
  } as unknown as AttentionDeps & {
    mcpOAuth: { summaryForCiphertext: ReturnType<typeof vi.fn> };
  };
}

describe("listAttention", () => {
  it("lists each kind across the member's Spaces, newest first, in the contract's shape", async () => {
    const { prisma } = fakePrisma();

    const output = await listAttention(deps(prisma), actor);
    const { items } = output;

    expect(AttentionListOutputSchema.parse(output)).toEqual(output);
    expect(output.spaceCount).toBe(2);
    expect(items.map((item) => [item.kind, item.spaceName])).toEqual([
      ["meeting", "Team"],
      ["approval", "Team"],
      ["question", "Home"],
      ["connector", "Team"],
      ["routine", "Home"],
    ]);
    expect(items[2]).toMatchObject({
      kind: "question",
      title: "Which plan?",
      botName: "Scout",
      botColor: "#F97316",
      threadId: "thread-scout",
      messageId: "msg-question",
      runId: "run-question",
      groupId: null,
      options: [
        { id: "choice-1", label: "Basic" },
        { id: "choice-2", label: "Pro" },
      ],
      href: "/app/bot-scout?m=msg-question",
    });
    expect(items[1]).toMatchObject({
      kind: "approval",
      title: "Send this email?",
      detail: "To: someone@example.test",
      groupId: "group-1",
      options: [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Deny" },
      ],
      href: "/app/g/group-1?m=msg-approval",
    });
    expect(items[3]).toMatchObject({
      kind: "connector",
      title: "Linear",
      serverId: "server-1",
      href: "/app?mcp=server-1",
    });
    expect(items[4]).toMatchObject({
      kind: "routine",
      title: "Morning digest",
      since: "2026-12-22T08:00:00.000Z",
      href: "/app/bot-scout?routine=routine-1",
    });
    expect(items[0]).toMatchObject({
      kind: "meeting",
      botName: "Clerk",
      since: "2026-12-24T11:30:00.000Z",
      href: "/app/bot-clerk",
    });
  });

  it("reads each Space as its own tenant, skipping paused and deleting Spaces", async () => {
    const { prisma, runWheres, memberWheres } = fakePrisma();

    await listAttention(deps(prisma), actor);

    expect(memberWheres[0]).toMatchObject({
      userId: "user-1",
      space: { deletingAt: null, pausedAt: null },
    });
    expect(runWheres.map((call) => call.space).sort()).toEqual(["space-1", "space-2"]);
    for (const call of runWheres) expect(call.where.spaceId).toBe(call.space);
  });

  it("scopes cards to bots the member may see and to their own private chats", async () => {
    const { prisma, runWheres } = fakePrisma();

    await listAttention(deps(prisma), actor);

    const owned = runWheres.find((call) => call.space === "space-1")?.where;
    const shared = runWheres.find((call) => call.space === "space-2")?.where;
    // A Space owner sees every bot; a member only Space-wide bots, their own and those shared with them.
    expect(owned?.bot).toEqual({ archivedAt: null, AND: [{}] });
    expect(shared?.bot).toEqual({
      archivedAt: null,
      AND: [
        {
          OR: [
            { access: "space" },
            { userId: "user-1" },
            { members: { some: { userId: "user-1" } } },
          ],
        },
      ],
    });
    for (const where of [owned, shared]) {
      expect(where?.thread).toEqual({
        OR: [{ memberUserId: null }, { memberUserId: "user-1" }],
        externalConversationId: null,
      });
      expect(where?.AND).toEqual([
        {
          OR: [
            { thread: { groupId: { not: null } } },
            { thread: { memberUserId: null }, bot: { conversationMode: { not: "private" } } },
            { thread: { memberUserId: "user-1" }, bot: { conversationMode: "private" } },
          ],
        },
      ]);
    }
  });

  it("leaves out connectors that are still signed in", async () => {
    const { prisma } = fakePrisma();

    const { items } = await listAttention(deps(prisma, "connected"), actor);

    expect(items.some((item) => item.kind === "connector")).toBe(false);
  });
});

describe("listSignInConnectors", () => {
  type Server = {
    id: string;
    name: string;
    endpoint: string;
    secretId: string | null;
    spaces: string[];
  };
  const jefa = "https://www.hirejefa.com";

  /** Servers per Space, and a sealed secret whose OAuth state is what `statusOf` says. */
  function connectorPrisma(servers: Server[]) {
    const spaceOf = () => {
      const context = currentDbContext();
      return context?.kind === "tenant" ? context.spaceId : undefined;
    };
    const serverWheres: Array<Record<string, unknown>> = [];
    const prisma = {
      spaceMember: {
        findUnique: vi.fn(async () => ({ organizationId: "org-1", member: { role: "member" } })),
        findMany: vi.fn(async () => [
          { spaceId: "space-1", role: "owner", space: { name: "Home" } },
          { spaceId: "space-2", role: "member", space: { name: "Team" } },
        ]),
      },
      mcpServer: {
        findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          serverWheres.push(where);
          const space = spaceOf();
          return servers
            .filter((server) => space !== undefined && server.spaces.includes(space))
            .map(({ spaces: _spaces, ...server }) => ({
              ...server,
              updatedAt: new Date("2026-12-23T09:00:00.000Z"),
            }));
        }),
      },
      secret: {
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          where.id.in.map((id) => ({ id, ciphertext: `sealed:${id}` })),
        ),
      },
    };
    return { prisma: prisma as unknown as PrismaClient, serverWheres };
  }

  function connectorDeps(
    prisma: PrismaClient,
    statusOf: (secretId: string | undefined) => "none" | "connected" | "reconnect",
  ) {
    const summaryForCiphertext = vi.fn(
      async (_ciphertext: string | undefined, secretId: string | undefined) => ({
        status: statusOf(secretId),
      }),
    );
    return {
      deps: { prisma, mcpOAuth: { summaryForCiphertext } } as unknown as AttentionDeps,
      summaryForCiphertext,
    };
  }

  it("reports nothing to wait for when the deployment names no origin", async () => {
    const { prisma, serverWheres } = connectorPrisma([]);
    const { deps, summaryForCiphertext } = connectorDeps(prisma, () => "none");

    const output = await listSignInConnectors(deps, actor, []);

    expect(output).toEqual({ configured: false, connectors: [], pending: false });
    expect(serverWheres).toEqual([]);
    expect(summaryForCiphertext).not.toHaveBeenCalled();
  });

  it("lists a connector at a configured origin that was never signed in, once across Spaces", async () => {
    const { prisma, serverWheres } = connectorPrisma([
      {
        id: "server-jefa",
        name: "JEFA",
        endpoint: `${jefa}/api/mcp/agent`,
        secretId: null,
        spaces: ["space-1", "space-2"],
      },
      {
        id: "server-linear",
        name: "Linear",
        endpoint: "https://mcp.linear.example/sse",
        secretId: null,
        spaces: ["space-1"],
      },
    ]);
    const { deps } = connectorDeps(prisma, () => "none");

    const output = await listSignInConnectors(deps, actor, [jefa]);

    expect(SignInConnectorsOutputSchema.parse(output)).toEqual(output);
    expect(output).toEqual({
      configured: true,
      connectors: [
        {
          serverId: "server-jefa",
          spaceId: "space-1",
          name: "JEFA",
          endpoint: `${jefa}/api/mcp/agent`,
        },
      ],
      pending: false,
    });
    // Servers without a stored credential are the ones that need the sign-in, so they are read too.
    expect(serverWheres[0]).toMatchObject({ userId: "user-1", enabled: true });
    expect(serverWheres[0]).not.toHaveProperty("secretId");
  });

  it("lists a connector whose grant was lost and leaves a connected one alone", async () => {
    const { prisma } = connectorPrisma([
      {
        id: "server-jefa",
        name: "JEFA",
        endpoint: `${jefa}/api/mcp/agent`,
        secretId: "secret-jefa",
        spaces: ["space-1"],
      },
      {
        id: "server-jefa-2",
        name: "JEFA (ops)",
        endpoint: `${jefa}/api/mcp/ops`,
        secretId: "secret-ops",
        spaces: ["space-2"],
      },
    ]);
    const { deps, summaryForCiphertext } = connectorDeps(prisma, (secretId) =>
      secretId === "secret-jefa" ? "connected" : "reconnect",
    );

    const output = await listSignInConnectors(deps, actor, [jefa]);

    expect(output.connectors.map((connector) => connector.serverId)).toEqual(["server-jefa-2"]);
    expect(output.pending).toBe(false);
    expect(summaryForCiphertext).toHaveBeenCalledWith(
      "sealed:secret-jefa",
      "secret-jefa",
      `${jefa}/api/mcp/agent`,
    );
  });

  it("says a configured origin is pending while no connector exists there yet", async () => {
    const { prisma } = connectorPrisma([
      {
        id: "server-linear",
        name: "Linear",
        endpoint: "https://mcp.linear.example/sse",
        secretId: null,
        spaces: ["space-1"],
      },
    ]);
    const { deps } = connectorDeps(prisma, () => "none");

    const output = await listSignInConnectors(deps, actor, [jefa, "https://mcp.linear.example"]);

    expect(output).toEqual({
      configured: true,
      connectors: [
        {
          serverId: "server-linear",
          spaceId: "space-1",
          name: "Linear",
          endpoint: "https://mcp.linear.example/sse",
        },
      ],
      pending: true,
    });
  });
});
