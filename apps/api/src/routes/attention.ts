import { listAttention } from "../attention/attention.js";
import type { RouterContext } from "./context.js";

export function attentionRoutes(ctx: RouterContext) {
  const { deps, authed, mcpOAuth } = ctx;
  return {
    attention: {
      list: authed.attention.list.handler(({ context }) =>
        listAttention({ prisma: deps.prisma, mcpOAuth }, context.actor),
      ),
    },
  };
}
