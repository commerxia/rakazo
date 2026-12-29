import { AsyncLocalStorage } from "node:async_hooks";
import type { AdapterContext } from "@rakazo/adapter-kit";

/**
 * Request headers JEFA's MCP servers (https://www.hirejefa.com) read to log each call: who set the
 * run going and one id for every request behind one answer. The names are JEFA's; they are sent
 * only to the origins listed in RAKAZO_MCP_CONTEXT_HEADER_ORIGINS, so a run id reaches no other
 * server.
 */
export const MCP_INVOCATION_HEADER = "x-jefa-invocation";
export const MCP_REQUEST_ID_HEADER = "x-jefa-request-id";

export const MCP_CONTEXT_HEADER_ORIGINS_ENV = "RAKAZO_MCP_CONTEXT_HEADER_ORIGINS";

/** `person` when a member asked in chat; `routine` for a schedule, heartbeat, ticket or other automation. */
export type McpInvocation = "person" | "routine";

export interface McpRequestContext {
  invocation: McpInvocation;
  /** Opaque, the same on every request behind one answer: the run id. */
  requestId: string;
}

const current = new AsyncLocalStorage<McpRequestContext>();

/** Runs `fn` with this context readable by every MCP request it sends, however the session is shared. */
export function withMcpRequestContext<T>(
  context: McpRequestContext | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return context ? current.run(context, fn) : fn();
}

export function currentMcpRequestContext(): McpRequestContext | undefined {
  return current.getStore();
}

const REQUEST_ID_MAX_LENGTH = 128;
const REQUEST_ID_DISALLOWED = /[^A-Za-z0-9._:-]/g;

/**
 * The run's context for a server's log. Absent outside a run (health probes, sign-in checks),
 * so those send no headers. A run whose invocation nobody recorded counts as automation.
 */
export function mcpRequestContextFor(
  context: Pick<AdapterContext, "runId" | "invocation">,
): McpRequestContext | undefined {
  if (!context.runId) return undefined;
  const requestId = context.runId
    .replace(REQUEST_ID_DISALLOWED, "")
    .slice(0, REQUEST_ID_MAX_LENGTH);
  if (!requestId) return undefined;
  return { invocation: context.invocation ?? "routine", requestId };
}

/** Comma-separated https origins; empty means no server gets the headers. */
export function parseMcpContextHeaderOrigins(value: string | undefined): string[] {
  const origins = new Set<string>();
  for (const entry of (value ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    let url: URL | undefined;
    try {
      url = new URL(trimmed);
    } catch {
      url = undefined;
    }
    const origin =
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/"
        ? url.origin
        : undefined;
    if (!origin) {
      throw new Error(
        `${MCP_CONTEXT_HEADER_ORIGINS_ENV} entries must be https origins (https://host[:port]): ${trimmed}`,
      );
    }
    origins.add(origin);
  }
  return [...origins];
}

/** The headers for a request to `origin`, or none when it is not listed or no run is current. */
export function mcpContextHeaders(
  origin: string,
  origins: readonly string[] | undefined,
  context: McpRequestContext | undefined = currentMcpRequestContext(),
): Record<string, string> | undefined {
  if (!context || !origins?.includes(origin)) return undefined;
  return {
    [MCP_INVOCATION_HEADER]: context.invocation,
    [MCP_REQUEST_ID_HEADER]: context.requestId,
  };
}
