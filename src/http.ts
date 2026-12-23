/**
 * Serve the MCP surface over **Streamable HTTP** — the `--http` alternative to
 * stdio, for a long-lived local server that several clients share.
 *
 * One {@link MeshService} (and so one device connection) backs every session;
 * each session gets its own `McpServer` + transport from {@link createServer}.
 *
 * Like the stdio server this is **ungated** and has no authentication (PRD §2,
 * §6): it is meant for this machine, or for a reverse proxy that checks callers.
 * What it does guard is a browser on this machine being used against it (DNS
 * rebinding): only known `Host` names are served, and an `Origin` header, when
 * there is one, must name one of them too.
 */
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import type { Clock, Duration, TimerHandle } from "./clock.js";
import { createServer } from "./server.js";
import type { MeshService } from "./service/mesh-service.js";

/** The one path served. */
export const HTTP_PATH = "/mcp";

/** Names that always mean "this machine". */
const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "::1"];

/** Options for {@link serveHttp}. */
export interface ServeHttpOptions {
  /** The device-facing core every session shares. Started and stopped by the caller. */
  service: MeshService;
  /** Drives session expiry. */
  clock: Clock;
  /** Address to listen on. */
  host: string;
  /** Port to listen on; `0` picks a free one (see {@link HttpServerHandle.port}). */
  port: number;
  /**
   * Host names to accept besides loopback and `host` itself — the public name
   * when a reverse proxy forwards the original `Host` header.
   */
  allowedHosts?: readonly string[];
  /** Drop a session after this long with no request or open stream (default `"30m"`). */
  sessionIdleTimeout?: Duration;
}

/** A running HTTP server, returned by {@link serveHttp}. */
export interface HttpServerHandle {
  /** The port actually bound. */
  port: number;
  /** Number of live sessions. */
  sessionCount(): number;
  /** Close every session, then the listener. */
  close(): Promise<void>;
}

interface Session {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  /** Requests and event streams currently open. */
  open: number;
  idleTimer: TimerHandle | undefined;
}

/** The host name of a `Host` header or URL, without port or IPv6 brackets. */
function hostNameOf(value: string, isUrl = false): string | undefined {
  try {
    const { hostname } = new URL(isUrl ? value : `http://${value}`);
    return hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return undefined;
  }
}

/** Answer with a JSON-RPC error body, the shape MCP clients expect. */
function reject(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/** Start serving `service` over Streamable HTTP. Rejects if the address can't be bound. */
export async function serveHttp(options: ServeHttpOptions): Promise<HttpServerHandle> {
  const { service, clock, host, port } = options;
  const idleTimeout = options.sessionIdleTimeout ?? "30m";
  const allowed = new Set(
    [...LOOPBACK_NAMES, host, ...(options.allowedHosts ?? [])].map((name) => name.toLowerCase()),
  );
  const sessions = new Map<string, Session>();

  /** Run one request on a session, keeping the session alive until it is answered. */
  async function handle(
    session: Session,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    session.open++;
    if (session.idleTimer !== undefined) clock.clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    res.once("close", () => {
      session.open--;
      const id = session.transport.sessionId;
      if (session.open > 0 || id === undefined || !sessions.has(id)) return;
      session.idleTimer = clock.setTimeout(() => void session.server.close(), idleTimeout);
    });
    await session.transport.handleRequest(req, res);
  }

  /** Open a session for a request that names none; only `initialize` keeps it. */
  async function handleNew(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const server = createServer({ service });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, session);
      },
    });
    const session: Session = { server, transport, open: 0, idleTimer: undefined };
    transport.onclose = () => {
      if (session.idleTimer !== undefined) clock.clearTimeout(session.idleTimer);
      if (transport.sessionId !== undefined) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await handle(session, req, res);
    if (transport.sessionId === undefined) await server.close();
  }

  const httpServer = createHttpServer((req, res) => {
    const origin = req.headers.origin;
    const hostName = hostNameOf(req.headers.host ?? "");
    const originName = origin === undefined ? hostName : hostNameOf(origin, true);
    if (hostName === undefined || !allowed.has(hostName)) {
      return reject(
        res,
        403,
        `Host "${req.headers.host ?? ""}" is not allowed; add it to MESHCORE_HTTP_ALLOWED_HOSTS.`,
      );
    }
    if (originName === undefined || !allowed.has(originName)) {
      return reject(res, 403, "Origin is not allowed.");
    }
    if ((req.url ?? "").split("?")[0] !== HTTP_PATH) {
      return reject(res, 404, `Not found; the MCP endpoint is ${HTTP_PATH}.`);
    }
    const id = req.headers["mcp-session-id"];
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (id !== undefined && session === undefined) {
      // Per the MCP spec a 404 tells the client to initialize again.
      return reject(res, 404, "Session not found.");
    }
    const done = session === undefined ? handleNew(req, res) : handle(session, req, res);
    done.catch((err: unknown) => {
      if (res.headersSent) res.destroy();
      else reject(res, 500, `Internal error: ${String(err)}`);
    });
  });

  await new Promise<void>((resolve, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(port, host, () => {
      httpServer.off("error", rejectListen);
      resolve();
    });
  });

  return {
    port: (httpServer.address() as AddressInfo).port,
    sessionCount: () => sessions.size,
    async close(): Promise<void> {
      await Promise.all([...sessions.values()].map((session) => session.server.close()));
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
}
