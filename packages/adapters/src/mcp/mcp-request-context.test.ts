import { runInvocation } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { McpConnector } from "./mcp-connector.js";
import {
  MCP_INVOCATION_HEADER,
  MCP_REQUEST_ID_HEADER,
  mcpContextHeaders,
  mcpRequestContextFor,
  parseMcpContextHeaderOrigins,
} from "./mcp-request-context.js";

const LISTED = "https://mcp.example.test";
const UNLISTED = "https://other.example.test";

const server = (id: string, origin: string) => ({
  id,
  slug: id,
  transport: "streamable_http",
  endpoint: `${origin}/mcp`,
  secretId: null,
  args: [],
  revision: 1,
});
const SERVERS = { listed: server("listed", LISTED), unlisted: server("unlisted", UNLISTED) };

type Seen = { origin: string; method: string; headers: Record<string, string> };

/** A Streamable HTTP MCP server at both origins that remembers the headers of every request. */
function fakeMcpServer() {
  const seen: Seen[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = JSON.parse(await request.text()) as { id?: number; method?: string };
    seen.push({
      origin: new URL(request.url).origin,
      method: message.method ?? "",
      headers: Object.fromEntries(request.headers.entries()),
    });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize")
      return reply({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1" },
      });
    if (message.method === "tools/list")
      return reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });
    if (message.method === "tools/call") return reply({ content: [{ type: "text", text: "ok" }] });
    return new Response(null, { status: 202 });
  });
  return { seen, fetch };
}

function connectorWith(fetch: typeof globalThis.fetch, contextHeaderOrigins: string[]) {
  const assignmentFor = (serverId: string) => {
    const found = Object.values(SERVERS).find((candidate) => candidate.id === serverId);
    return found
      ? {
          botId: "bot-1",
          serverId,
          spaceId: "w1",
          userId: "u1",
          allowAllTools: true,
          allowedTools: [],
          server: found,
        }
      : null;
  };
  const prisma = {
    mcpServer: { findMany: async () => [], findFirst: async () => null },
    spacePolicy: { findUnique: async () => null },
    botMcpServer: {
      findFirst: vi.fn(async ({ where }: { where: { serverId: string } }) =>
        assignmentFor(where.serverId),
      ),
    },
  };
  return new McpConnector(prisma as never, {} as never, {
    network: {
      fetch,
      resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
    },
    contextHeaderOrigins,
  });
}

/** The context a run built from a run row with this trigger hands its tools. */
function runContext(runId: string, trigger: string) {
  return {
    operationId: runId,
    traceId: runId,
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    runId,
    invocation: runInvocation(trigger),
    signal: new AbortController().signal,
  };
}

async function callEcho(
  connector: McpConnector,
  serverId: keyof typeof SERVERS,
  context: ReturnType<typeof runContext>,
) {
  const events: unknown[] = [];
  for await (const event of connector.execute(
    {
      tool: `mcp__${serverId}__echo`,
      args: {},
      route: { connectorId: "mcp", resourceId: SERVERS[serverId].id, toolName: "echo" },
    } as never,
    context as never,
  ))
    events.push(event);
  expect(events).toMatchObject([{ type: "result" }]);
}

const contextHeaders = (request: Seen) => ({
  invocation: request.headers[MCP_INVOCATION_HEADER],
  requestId: request.headers[MCP_REQUEST_ID_HEADER],
});

describe("MCP request context headers", () => {
  it("tells a listed server who asked and which answer each call belongs to", async () => {
    const { seen, fetch } = fakeMcpServer();
    const connector = connectorWith(fetch, [LISTED]);
    try {
      const person = runContext("clpersonrun00000000000001", "user");
      await callEcho(connector, "listed", person);
      await callEcho(connector, "listed", person);
      const routine = runContext("clroutinerun0000000000002", "routine");
      await callEcho(connector, "listed", routine);

      const calls = seen.filter((request) => request.method === "tools/call");
      expect(calls.map(contextHeaders)).toEqual([
        { invocation: "person", requestId: "clpersonrun00000000000001" },
        { invocation: "person", requestId: "clpersonrun00000000000001" },
        { invocation: "routine", requestId: "clroutinerun0000000000002" },
      ]);
      // The session opened by the first run was reused by the second, with its own headers.
      expect(seen.filter((request) => request.method === "initialize")).toHaveLength(1);
      // Every JSON-RPC request carries the context, not only tool calls.
      for (const request of seen) {
        expect(request.headers[MCP_INVOCATION_HEADER]).toMatch(/^(person|routine)$/);
        expect(request.headers[MCP_REQUEST_ID_HEADER]).toMatch(/^cl\w+$/);
      }
    } finally {
      await connector.close();
    }
  });

  it("sends nothing to a server whose origin is not listed", async () => {
    const { seen, fetch } = fakeMcpServer();
    const connector = connectorWith(fetch, [LISTED]);
    try {
      await callEcho(connector, "unlisted", runContext("clpersonrun00000000000001", "user"));
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) {
        expect(request.origin).toBe(UNLISTED);
        expect(request.headers).not.toHaveProperty(MCP_INVOCATION_HEADER);
        expect(request.headers).not.toHaveProperty(MCP_REQUEST_ID_HEADER);
      }
    } finally {
      await connector.close();
    }
  });

  it("sends nothing anywhere by default", async () => {
    const { seen, fetch } = fakeMcpServer();
    const connector = connectorWith(fetch, parseMcpContextHeaderOrigins(undefined));
    try {
      await callEcho(connector, "listed", runContext("clpersonrun00000000000001", "user"));
      for (const request of seen) {
        expect(request.headers).not.toHaveProperty(MCP_INVOCATION_HEADER);
        expect(request.headers).not.toHaveProperty(MCP_REQUEST_ID_HEADER);
      }
    } finally {
      await connector.close();
    }
  });

  it("maps a run's trigger to who set it going", () => {
    expect(runInvocation("user")).toBe("person");
    expect(runInvocation("messaging")).toBe("person");
    expect(runInvocation("follow_up", "user")).toBe("person");
    expect(runInvocation("follow_up", "assistant")).toBe("routine");
    expect(runInvocation("follow_up")).toBe("routine");
    for (const trigger of [
      "routine",
      "tickets",
      "heartbeat",
      "helper",
      "helper_result",
      "bot_message",
      "webhook",
      "created",
      "spawn",
      "skill",
      "reaction",
      null,
      undefined,
    ])
      expect(runInvocation(trigger)).toBe("routine");
  });

  it("keeps the request id opaque and within the server's charset and length", () => {
    expect(mcpRequestContextFor({ runId: "clabc123", invocation: "person" })).toEqual({
      invocation: "person",
      requestId: "clabc123",
    });
    expect(mcpRequestContextFor({ runId: "a b@c/d", invocation: "routine" })?.requestId).toBe(
      "abcd",
    );
    expect(
      mcpRequestContextFor({ runId: "x".repeat(200), invocation: "routine" })?.requestId,
    ).toHaveLength(128);
    // Outside a run there is nothing to report; an unrecorded invocation counts as automation.
    expect(mcpRequestContextFor({})).toBeUndefined();
    expect(mcpRequestContextFor({ runId: "clabc123" })?.invocation).toBe("routine");
  });

  it("builds headers only for a listed origin with a current run", () => {
    const context = { invocation: "person" as const, requestId: "clabc123" };
    expect(mcpContextHeaders(LISTED, [LISTED], context)).toEqual({
      [MCP_INVOCATION_HEADER]: "person",
      [MCP_REQUEST_ID_HEADER]: "clabc123",
    });
    expect(mcpContextHeaders(UNLISTED, [LISTED], context)).toBeUndefined();
    expect(mcpContextHeaders(LISTED, [], context)).toBeUndefined();
    expect(mcpContextHeaders(LISTED, [LISTED], undefined)).toBeUndefined();
  });

  it("reads the origin list from the environment", () => {
    expect(parseMcpContextHeaderOrigins(undefined)).toEqual([]);
    expect(parseMcpContextHeaderOrigins("")).toEqual([]);
    expect(
      parseMcpContextHeaderOrigins(" https://www.hirejefa.com, https://mcp.example.test/ ,"),
    ).toEqual(["https://www.hirejefa.com", "https://mcp.example.test"]);
    expect(parseMcpContextHeaderOrigins("https://a.test:8443,https://a.test:8443")).toEqual([
      "https://a.test:8443",
    ]);
    expect(() => parseMcpContextHeaderOrigins("http://insecure.test")).toThrow(
      /RAKAZO_MCP_CONTEXT_HEADER_ORIGINS/,
    );
    expect(() => parseMcpContextHeaderOrigins("https://a.test/mcp")).toThrow(/https origins/);
    expect(() => parseMcpContextHeaderOrigins("not a url")).toThrow(/https origins/);
  });
});
