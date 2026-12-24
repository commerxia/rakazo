import { Trans, useLingui } from "@lingui/react/macro";
import type { AttentionItem, AttentionOption } from "@rakazo/contracts";
import {
  BotAvatar,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Plug } from "lucide-react";
import { formatRelativeTime } from "../../../lib/locale/relative-time";
import type { SpaceQueries } from "../../../lib/query/query";
import { useSave } from "../../../lib/query/query";

/** The sidebar section's key in the collapsed-sections set. */
export const ATTENTION_SECTION_KEY = "needs-you";

/** How often the list is read again between focus returns and change signals. */
const REFRESH_MS = 60_000;

/**
 * Everything waiting on the person across their Spaces: a question answered in place, the rest
 * opened with one tap. Hidden while nothing waits.
 */
export function SidebarAttention({
  queries,
  enabled,
  mini,
  collapsed,
  onToggle,
  openSpaceChat,
}: {
  queries: SpaceQueries;
  enabled: boolean;
  mini: boolean;
  collapsed: boolean;
  onToggle: () => void;
  openSpaceChat: (spaceId: string, path: string) => void;
}) {
  const { t } = useLingui();
  const query = useQuery({
    ...queries.attention.list.queryOptions(),
    enabled,
    refetchInterval: REFRESH_MS,
    refetchOnWindowFocus: "always",
  });
  const items = query.data?.items ?? [];
  if (mini || items.length === 0) return null;
  const title = t`Needs you`;
  // Rows name their Space only when the person has more than one.
  const showSpace = (query.data?.spaceCount ?? 0) > 1;
  return (
    <section
      aria-label={title}
      data-testid="sidebar-attention"
      className="mb-1 flex flex-col gap-0.5"
    >
      <Collapsible open={!collapsed} onOpenChange={onToggle}>
        <CollapsibleTrigger
          className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-body-sm text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
          aria-label={collapsed ? t`Expand ${title}` : t`Collapse ${title}`}
        >
          <span className="truncate">{title}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span
              data-testid="sidebar-attention-count"
              className="rounded-full bg-primary px-1.5 text-label text-primary-foreground tabular-nums"
            >
              {items.length}
            </span>
            <ChevronDown
              size={14}
              strokeWidth={1.8}
              aria-hidden="true"
              className={`motion-safe:transition-transform ${collapsed ? "-rotate-90 rtl:rotate-90" : ""}`}
            />
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-0.5">
          {items.map((item) => (
            <AttentionRow
              key={item.id}
              item={item}
              queries={queries}
              showSpace={showSpace}
              onOpen={() => openSpaceChat(item.spaceId, item.href)}
            />
          ))}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

function AttentionRow({
  item,
  queries,
  showSpace,
  onOpen,
}: {
  item: AttentionItem;
  queries: SpaceQueries;
  showSpace: boolean;
  onOpen: () => void;
}) {
  const { t } = useLingui();
  // The answer goes to the card's own Space, whichever one the shell has open.
  const answer = useSave<AttentionOption>({
    spaceId: item.spaceId,
    save: (option, rpc) =>
      item.kind === "question" || item.kind === "approval"
        ? rpc.threads.answer({
            ...(item.groupId ? { groupId: item.groupId } : { botId: item.botId ?? "" }),
            runId: item.runId,
            messageId: item.messageId,
            answer: option.id,
          })
        : Promise.resolve(),
    stale: [queries.attention.list.queryKey()],
    failed: t`Could not submit this answer`,
  });
  const label =
    item.kind === "approval"
      ? t`Approval needed`
      : item.kind === "connector"
        ? t`Sign in again to ${item.title}`
        : item.kind === "routine"
          ? t`Routine paused: ${item.title}`
          : item.kind === "meeting"
            ? t`Meeting bot waiting`
            : item.title;
  // The approval card's own words come under its label, so the row says what is being approved.
  const detail = item.kind === "approval" ? item.title : undefined;
  const options = item.kind === "question" ? item.options : undefined;

  return (
    <div className="flex flex-col rounded-xl hover:bg-sidebar-accent">
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-start focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
      >
        {item.botId && item.botColor ? (
          <BotAvatar
            identity={item.botId}
            color={item.botColor}
            avatarSet={item.botAvatarSet}
            size={28}
            className="mt-0.5"
          />
        ) : (
          <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
            <Plug size={14} strokeWidth={1.8} aria-hidden="true" />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate text-body font-medium text-sidebar-foreground">
              {item.botName ?? item.title}
            </span>
            <span className="shrink-0 text-label text-muted-foreground/80">
              {formatRelativeTime(item.since)}
            </span>
          </span>
          {showSpace ? (
            <span className="block truncate text-label text-muted-foreground/80">
              {item.spaceName}
            </span>
          ) : null}
          <span className="line-clamp-2 text-body-sm text-muted-foreground">{label}</span>
          {detail ? (
            <span className="block truncate text-body-sm text-muted-foreground/80">{detail}</span>
          ) : null}
        </span>
      </button>
      {options?.length ? (
        <div className="flex flex-wrap gap-1 px-2.5 pb-2 ps-[46px]">
          {options.map((option) => (
            <Button
              key={option.id}
              type="button"
              size="sm"
              variant="secondary"
              disabled={answer.pending}
              onClick={() => answer.run(option)}
            >
              {answer.pending && answer.input?.id === option.id ? (
                <Trans>Sending…</Trans>
              ) : (
                option.label
              )}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
