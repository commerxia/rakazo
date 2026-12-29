import * as z from "zod";
import { BotAvatarSetSchema } from "../bots/bot-avatar.js";
import { Id, IsoDate } from "../ids.js";

/** One choice a waiting card offers; `id` is what `threads.answer` takes, `label` what people read. */
const AttentionOptionSchema = z.object({ id: z.string(), label: z.string() });
export type AttentionOption = z.infer<typeof AttentionOptionSchema>;

const attentionBase = {
  id: Id,
  spaceId: Id,
  spaceName: z.string(),
  botId: Id.optional(),
  botName: z.string().optional(),
  botColor: z.string().optional(),
  botAvatarSet: BotAvatarSetSchema.optional(),
  /** When the item started waiting on the person. */
  since: IsoDate,
  /** The subject in its own words: the question, the approval's text, the server or routine name. */
  title: z.string(),
  detail: z.string().optional(),
  /** The in-app route that opens the exact place, within `spaceId`. */
  href: z.string(),
};

const waitingCard = {
  ...attentionBase,
  threadId: Id,
  messageId: Id,
  runId: Id,
  /** Set when the card sits in a group chat; `threads.answer` then targets the group. */
  groupId: Id.nullable(),
  options: z.array(AttentionOptionSchema).optional(),
};

/** Everything waiting on one person across their Spaces, each kind answered or opened its own way. */
const AttentionItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("question"), ...waitingCard }),
  z.object({ kind: z.literal("approval"), ...waitingCard }),
  z.object({ kind: z.literal("connector"), ...attentionBase, serverId: Id }),
  z.object({ kind: z.literal("routine"), ...attentionBase, routineId: Id }),
  z.object({ kind: z.literal("meeting"), ...attentionBase, sessionId: Id }),
]);
export type AttentionItem = z.infer<typeof AttentionItemSchema>;

export const AttentionListOutputSchema = z.object({
  items: z.array(AttentionItemSchema),
  /** How many Spaces were looked at; rows name their Space only when there is more than one. */
  spaceCount: z.number().int().nonnegative(),
});
export type AttentionListOutput = z.infer<typeof AttentionListOutputSchema>;

/** One of the member's own remote connectors that the deployment wants signed in before the app opens. */
const SignInConnectorSchema = z.object({
  serverId: Id,
  /** A Space the member may sign in to the server from; the grant then serves every Space it is in. */
  spaceId: Id,
  name: z.string(),
  endpoint: z.string(),
});
export type SignInConnector = z.infer<typeof SignInConnectorSchema>;

export const SignInConnectorsOutputSchema = z.object({
  /** Whether the deployment names any origin to connect at sign-in; false means never wait. */
  configured: z.boolean(),
  /** Connectors at those origins without a working grant, one per server. */
  connectors: z.array(SignInConnectorSchema),
  /** A configured origin has no connector yet: enrollment is still installing it, so a caller may wait. */
  pending: z.boolean(),
});
export type SignInConnectorsOutput = z.infer<typeof SignInConnectorsOutputSchema>;
