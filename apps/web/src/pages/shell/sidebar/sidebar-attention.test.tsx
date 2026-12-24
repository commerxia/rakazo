// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type { AttentionItem } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SpaceQueries } from "../../../lib/query/query";
import { SidebarAttention } from "./sidebar-attention";

const { answer, rpcForSpace } = vi.hoisted(() => {
  const answer = vi.fn(async () => ({ ok: true as const }));
  return { answer, rpcForSpace: vi.fn(() => ({ threads: { answer } })) };
});
vi.mock("../../../lib/query/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/query/rpc")>()),
  rpcForSpace,
}));
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    BotAvatar: ({ identity }: { identity?: string }) => <span data-testid={`avatar-${identity}`} />,
    Button: ({
      size: _size,
      variant: _variant,
      ...props
    }: ComponentProps<"button"> & { size?: string; variant?: string }) => <button {...props} />,
    Collapsible: Container,
    CollapsibleContent: Container,
    CollapsibleTrigger: (props: ComponentProps<"button">) => <button type="button" {...props} />,
    toast: { error: vi.fn() },
  };
});

const question: AttentionItem = {
  kind: "question",
  id: "card:msg-1",
  spaceId: "space-2",
  spaceName: "Team",
  botId: "bot-scout",
  botName: "Scout",
  botColor: "#F97316",
  since: new Date(Date.now() - 3 * 60_000).toISOString(),
  title: "Which plan?",
  threadId: "thread-1",
  messageId: "msg-1",
  runId: "run-1",
  groupId: null,
  options: [
    { id: "choice-1", label: "Basic" },
    { id: "choice-2", label: "Pro" },
  ],
  href: "/app/bot-scout?m=msg-1",
};
const routine: AttentionItem = {
  kind: "routine",
  id: "routine:r-1",
  spaceId: "space-1",
  spaceName: "Home",
  botId: "bot-clerk",
  botName: "Clerk",
  botColor: "#2563EB",
  since: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  title: "Morning digest",
  routineId: "r-1",
  href: "/app/bot-clerk?routine=r-1",
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
const list = vi.fn<() => Promise<{ items: AttentionItem[]; spaceCount: number }>>();
const queryKey = ["attention", "list"];
const queries = {
  attention: {
    list: { queryOptions: () => ({ queryKey, queryFn: () => list() }), queryKey: () => queryKey },
  },
} as unknown as SpaceQueries;

beforeEach(() => {
  notifyManager.setScheduler((callback) => callback());
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  i18n.load("en", {});
  i18n.activate("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

async function render(props: Partial<ComponentProps<typeof SidebarAttention>> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <SidebarAttention
          queries={queries}
          enabled
          mini={false}
          collapsed={false}
          onToggle={vi.fn()}
          openSpaceChat={vi.fn()}
          {...props}
        />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await flush();
  });
}

const buttons = () => [...host.querySelectorAll("button")];

it("stays hidden while nothing waits", async () => {
  list.mockResolvedValue({ items: [], spaceCount: 2 });

  await render();

  expect(host.querySelector('[data-testid="sidebar-attention"]')).toBeNull();
});

it("lists what waits with its bot, Space, label and age, and opens the item in its Space", async () => {
  list.mockResolvedValue({ items: [question, routine], spaceCount: 2 });
  const openSpaceChat = vi.fn();

  await render({ openSpaceChat });

  expect(host.querySelector('[data-testid="sidebar-attention-count"]')?.textContent).toBe("2");
  const text = host.textContent ?? "";
  expect(text).toContain("Scout");
  expect(text).toContain("Team");
  expect(text).toContain("Which plan?");
  expect(text).toContain("3m ago");
  expect(text).toContain("Routine paused: Morning digest");
  expect(host.querySelector('[data-testid="avatar-bot-clerk"]')).not.toBeNull();
  const row = buttons().find((button) => button.textContent?.includes("Clerk"));
  await act(async () => row?.click());
  expect(openSpaceChat).toHaveBeenCalledWith("space-1", "/app/bot-clerk?routine=r-1");
});

it("answers a choice question in the card's Space, then reads the list again", async () => {
  list
    .mockResolvedValueOnce({ items: [question], spaceCount: 2 })
    .mockResolvedValueOnce({ items: [], spaceCount: 2 });

  await render();
  const pro = buttons().find((button) => button.textContent === "Pro");
  expect(pro).toBeDefined();
  await act(async () => pro?.click());
  await act(async () => {
    await flush();
  });

  expect(rpcForSpace).toHaveBeenCalledWith("space-2");
  expect(answer).toHaveBeenCalledWith({
    botId: "bot-scout",
    runId: "run-1",
    messageId: "msg-1",
    answer: "choice-2",
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[data-testid="sidebar-attention"]')).toBeNull();
});

it("names the Space only when the person has more than one", async () => {
  list.mockResolvedValue({ items: [question], spaceCount: 1 });

  await render();

  expect(host.textContent).not.toContain("Team");
});
