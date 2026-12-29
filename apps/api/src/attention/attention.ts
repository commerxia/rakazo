import type { McpOAuthBroker, McpOAuthSummary } from "@rakazo/adapters";
import type {
  Actor,
  AttentionItem,
  AttentionListOutput,
  AttentionOption,
  MessageBlock,
  SignInConnectorsOutput,
} from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  BACKGROUND_RUN_TRIGGERS,
  HELPER_RESULT_TRIGGER,
  isApprovalAskBlock,
  isPendingTakeoverComputer,
  WAITING_ON_USER_RUN_STATUSES,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  GUEST_ROLE,
  homeOrganizationId,
  isOwnerRole,
  mcpServerIn,
  memberVisibleWhere,
  pendingAskIn,
  routineActorVisibleWhere,
  runAsTenant,
  serverSecretIn,
  storedMessageBlocks,
  visibleBotWhere,
  waitingCardMessages,
} from "@rakazo/db";

export type AttentionDeps = {
  prisma: PrismaClient;
  mcpOAuth: Pick<McpOAuthBroker, "summaryForCiphertext">;
};

type Membership = { spaceId: string; spaceName: string; owner: boolean };
type Scope = { spaceId: string; userId: string };
type BotFacts = { id: string; name: string; color: string; avatarSet: string };

// Background ticket work and helpers show on the board and the helper's card, as in the activity list.
const HIDDEN_TRIGGERS = [
  ...BACKGROUND_RUN_TRIGGERS,
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
] as const;

const BOT_SELECT = { id: true, name: true, color: true, avatarSet: true } as const;

function botFields(bot: BotFacts) {
  return {
    botId: bot.id,
    botName: bot.name,
    botColor: bot.color,
    botAvatarSet: bot.avatarSet as AttentionItem["botAvatarSet"],
  };
}

function chatPath(botId: string, groupId: string | null): string {
  return groupId ? `/app/g/${encodeURIComponent(groupId)}` : `/app/${encodeURIComponent(botId)}`;
}

/**
 * Everything waiting on `actor` in every Space they belong to, newest first. Read-only: a question
 * is answered through `threads.answer`, a connector through `mcp.oauth.begin`, the rest by opening
 * the place the item points at.
 */
export async function listAttention(
  deps: AttentionDeps,
  actor: Actor,
): Promise<AttentionListOutput> {
  const memberships = await listMemberships(deps.prisma, actor);
  const perSpace = await Promise.all(
    memberships.map((membership) =>
      runAsTenant({ spaceId: membership.spaceId, userId: actor.userId }, () =>
        spaceAttention(deps, { spaceId: membership.spaceId, userId: actor.userId }, membership),
      ),
    ),
  );
  const items = dedupeConnectors(perSpace.flat());
  items.sort((a, b) => b.since.localeCompare(a.since) || a.id.localeCompare(b.id));
  return { items, spaceCount: memberships.length };
}

/** The Spaces the sidebar lists: the member's home organization's, plus any they are a guest in. */
async function listMemberships(prisma: PrismaClient, actor: Actor): Promise<Membership[]> {
  const organizationId = await homeOrganizationId(prisma, actor);
  const rows = await prisma.spaceMember.findMany({
    where: {
      userId: actor.userId,
      OR: [{ organizationId }, { member: { role: GUEST_ROLE } }],
      space: { deletingAt: null, pausedAt: null },
    },
    select: { spaceId: true, role: true, space: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((row) => ({
    spaceId: row.spaceId,
    spaceName: row.space.name,
    owner: isOwnerRole(row.role),
  }));
}

async function spaceAttention(
  deps: AttentionDeps,
  scope: Scope,
  membership: Membership,
): Promise<AttentionItem[]> {
  const [cards, connectors, routines, meetings] = await Promise.all([
    waitingCards(deps.prisma, scope, membership),
    connectorsNeedingSignIn(deps, scope, membership),
    pausedRoutines(deps.prisma, scope, membership),
    waitingMeetings(deps.prisma, scope, membership),
  ]);
  return [...cards, ...connectors, ...routines, ...meetings];
}

/** Runs paused on a card the member may answer: a question, an approval or a computer takeover. */
async function waitingCards(
  prisma: PrismaClient,
  scope: Scope,
  membership: Membership,
): Promise<AttentionItem[]> {
  const runs = await prisma.run.findMany({
    where: {
      spaceId: scope.spaceId,
      status: { in: [...WAITING_ON_USER_RUN_STATUSES] },
      trigger: { notIn: [...HIDDEN_TRIGGERS] },
      bot: { archivedAt: null, AND: [visibleBotWhere(scope.userId, membership.owner)] },
      // Another member's private chat never shows up, nor a direct chat the bot's mode hides.
      thread: { ...memberVisibleWhere(scope.userId), externalConversationId: null },
      AND: [
        {
          OR: [
            { thread: { groupId: { not: null } } },
            { thread: { memberUserId: null }, bot: { conversationMode: { not: "private" } } },
            { thread: { memberUserId: scope.userId }, bot: { conversationMode: "private" } },
          ],
        },
      ],
    },
    select: {
      id: true,
      botId: true,
      threadId: true,
      status: true,
      updatedAt: true,
      bot: { select: BOT_SELECT },
      thread: { select: { groupId: true } },
    },
  });
  if (runs.length === 0) return [];
  const cards = await waitingCardMessages(prisma, runs);
  const cardIds = [...cards.values()].map((card) => card.id);
  if (cardIds.length === 0) return [];
  const messages = await prisma.message.findMany({
    where: { id: { in: cardIds } },
    select: { id: true, runId: true, blocks: true, createdAt: true },
  });
  const byRun = new Map(messages.map((message) => [message.runId, message]));
  const items: AttentionItem[] = [];
  for (const run of runs) {
    const message = byRun.get(run.id);
    if (!message) continue;
    const card = cardContent(message, run.status);
    if (!card) continue;
    const path = chatPath(run.botId, run.thread.groupId);
    items.push({
      ...card,
      id: `card:${message.id}`,
      spaceId: scope.spaceId,
      spaceName: membership.spaceName,
      ...botFields(run.bot),
      since: message.createdAt.toISOString(),
      threadId: run.threadId,
      messageId: message.id,
      runId: run.id,
      groupId: run.thread.groupId,
      href: `${path}?m=${encodeURIComponent(message.id)}`,
    });
  }
  return items;
}

type CardContent = Pick<
  Extract<AttentionItem, { kind: "question" | "approval" }>,
  "kind" | "title" | "detail" | "options"
>;

/** What the waiting card asks. Options come only from a plain choice question. */
function cardContent(
  message: { id: string; blocks: unknown },
  status: string,
): CardContent | undefined {
  if (status === "waiting_takeover") {
    const takeover = storedMessageBlocks(message).find(isPendingTakeoverComputer) as
      | Extract<MessageBlock, { kind: "computer" }>
      | undefined;
    return takeover ? { kind: "question", title: takeover.text } : undefined;
  }
  const ask = pendingAskIn(message)?.ask;
  if (!ask) return undefined;
  const options: AttentionOption[] | undefined = ask.actions?.map((action) => ({
    id: action.id,
    label: action.label,
  }));
  const detail = ask.detail?.trim() ? ask.detail : undefined;
  if (isApprovalAskBlock(ask)) return { kind: "approval", title: ask.text, detail, options };
  // A secret request and an instruction change are answered on the card itself.
  const answerable = !ask.input && !ask.instructionUpdate && !ask.settingsUpdate;
  return {
    kind: "question",
    title: ask.text,
    detail,
    options: answerable && options?.length ? options : undefined,
  };
}

type OwnRemoteServer = {
  id: string;
  name: string;
  endpoint: string;
  updatedAt: Date;
  status: McpOAuthSummary["status"];
};

/**
 * The member's own enabled remote servers in `scope`, each with the state of its OAuth grant.
 * `withoutCredential` also lists servers that have never been signed in to, which hold no secret.
 */
async function ownRemoteServers(
  deps: AttentionDeps,
  scope: Scope,
  withoutCredential: boolean,
): Promise<OwnRemoteServer[]> {
  const servers = await deps.prisma.mcpServer.findMany({
    where: {
      ...mcpServerIn(scope),
      userId: scope.userId,
      organizationId: null,
      enabled: true,
      endpoint: { not: null },
      ...(withoutCredential ? {} : { secretId: { not: null } }),
    },
    select: { id: true, name: true, endpoint: true, secretId: true, updatedAt: true },
  });
  if (servers.length === 0) return [];
  const secretIds = servers.flatMap((server) => (server.secretId ? [server.secretId] : []));
  const secrets = secretIds.length
    ? await deps.prisma.secret.findMany({
        where: { id: { in: secretIds }, ...serverSecretIn(scope) },
        select: { id: true, ciphertext: true },
      })
    : [];
  const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
  const listed: OwnRemoteServer[] = [];
  for (const server of servers) {
    if (!server.endpoint) continue;
    const ciphertext = server.secretId ? ciphertextById.get(server.secretId) : undefined;
    if (!ciphertext && !withoutCredential) continue;
    const summary = await deps.mcpOAuth.summaryForCiphertext(
      ciphertext,
      server.secretId ?? undefined,
      server.endpoint,
    );
    listed.push({
      id: server.id,
      name: server.name,
      endpoint: server.endpoint,
      updatedAt: server.updatedAt,
      status: summary.status,
    });
  }
  return listed;
}

/** The member's own remote servers whose OAuth grant was lost: signing in again restores them. */
async function connectorsNeedingSignIn(
  deps: AttentionDeps,
  scope: Scope,
  membership: Membership,
): Promise<AttentionItem[]> {
  const servers = await ownRemoteServers(deps, scope, false);
  return servers
    .filter((server) => server.status === "reconnect")
    .map((server) => ({
      kind: "connector" as const,
      id: `connector:${server.id}`,
      spaceId: scope.spaceId,
      spaceName: membership.spaceName,
      since: server.updatedAt.toISOString(),
      title: server.name,
      serverId: server.id,
      href: `/app?mcp=${encodeURIComponent(server.id)}`,
    }));
}

/** One stored address that does not parse must not fail the list, so this never throws. */
function originOf(endpoint: string): string | undefined {
  return URL.canParse(endpoint) ? new URL(endpoint).origin : undefined;
}

/**
 * JEFA fork: the connectors at `origins` (RAKAZO_CONNECT_ON_SIGNIN_ORIGINS) the member has not
 * signed in to, across the Spaces they belong to. The web app sends a person who has just signed
 * in through the first one's OAuth before opening the app. A server shared across Spaces is
 * listed once, with the first Space it was found in. `pending` says an origin has no connector
 * at all yet: enrollment installs the default plugins after the sign-in returns, so the caller
 * may wait a moment and ask again.
 */
export async function listSignInConnectors(
  deps: AttentionDeps,
  actor: Actor,
  origins: readonly string[],
): Promise<SignInConnectorsOutput> {
  if (origins.length === 0) return { configured: false, connectors: [], pending: false };
  const memberships = await listMemberships(deps.prisma, actor);
  const perSpace = await Promise.all(
    memberships.map((membership) => {
      const scope = { spaceId: membership.spaceId, userId: actor.userId };
      return runAsTenant(scope, async () =>
        (await ownRemoteServers(deps, scope, true))
          .filter((server) => {
            const origin = originOf(server.endpoint);
            return origin !== undefined && origins.includes(origin);
          })
          .map((server) => ({ ...server, spaceId: scope.spaceId })),
      );
    }),
  );
  const seen = new Set<string>();
  const found = perSpace.flat().filter((server) => {
    if (seen.has(server.id)) return false;
    seen.add(server.id);
    return true;
  });
  const present = new Set(found.map((server) => originOf(server.endpoint)));
  return {
    configured: true,
    connectors: found
      .filter((server) => server.status !== "connected")
      .map((server) => ({
        serverId: server.id,
        spaceId: server.spaceId,
        name: server.name,
        endpoint: server.endpoint,
      })),
    pending: origins.some((origin) => !present.has(origin)),
  };
}

/** A server shared across Spaces needs one sign-in, so it is listed once. */
function dedupeConnectors(items: AttentionItem[]): AttentionItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (item.kind !== "connector") return true;
    if (seen.has(item.serverId)) return false;
    seen.add(item.serverId);
    return true;
  });
}

async function pausedRoutines(
  prisma: PrismaClient,
  scope: Scope,
  membership: Membership,
): Promise<AttentionItem[]> {
  const rows = await prisma.routine.findMany({
    where: {
      spaceId: scope.spaceId,
      bot: { archivedAt: null, AND: [visibleBotWhere(scope.userId, membership.owner)] },
      AND: [
        routineActorVisibleWhere(scope.userId),
        { OR: [{ failurePaused: true }, { failurePausedAt: { not: null } }] },
      ],
    },
    select: {
      id: true,
      name: true,
      failurePausedAt: true,
      updatedAt: true,
      bot: { select: BOT_SELECT },
    },
  });
  return rows.map((row) => ({
    kind: "routine",
    id: `routine:${row.id}`,
    spaceId: scope.spaceId,
    spaceName: membership.spaceName,
    ...botFields(row.bot),
    since: (row.failurePausedAt ?? row.updatedAt).toISOString(),
    title: row.name,
    routineId: row.id,
    href: `${chatPath(row.bot.id, null)}?routine=${encodeURIComponent(row.id)}`,
  }));
}

/** Meeting bots in a lobby, waiting to be let in. */
async function waitingMeetings(
  prisma: PrismaClient,
  scope: Scope,
  membership: Membership,
): Promise<AttentionItem[]> {
  const rows = await prisma.meetingSession.findMany({
    where: {
      spaceId: scope.spaceId,
      status: "waiting",
      bot: { archivedAt: null, AND: [visibleBotWhere(scope.userId, membership.owner)] },
    },
    select: {
      id: true,
      platform: true,
      requestedAt: true,
      createdAt: true,
      bot: { select: BOT_SELECT },
    },
  });
  return rows.map((row) => ({
    kind: "meeting",
    id: `meeting:${row.id}`,
    spaceId: scope.spaceId,
    spaceName: membership.spaceName,
    ...botFields(row.bot),
    since: (row.requestedAt ?? row.createdAt).toISOString(),
    title: row.platform,
    sessionId: row.id,
    href: chatPath(row.bot.id, null),
  }));
}
