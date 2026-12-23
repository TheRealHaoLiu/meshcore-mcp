/**
 * Streamable HTTP serving ({@link serveHttp}): real MCP `Client`s over a real
 * loopback socket, against the sim-backed service. The device side stays on the
 * virtual clock; only the HTTP hop is real.
 */
import { request } from "node:http";

import { contact, defineWorld, node, traffic } from "@dpup/meshcore-sim";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { serveHttp } from "../src/http.js";
import type { HttpServerHandle, ServeHttpOptions } from "../src/http.js";
import { TRAFFIC_LIVE_URI } from "../src/index.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(
  options: Partial<ServeHttpOptions> = {},
): Promise<{ h: SimServer; http: HttpServerHandle }> {
  const h = await makeSimServer({
    world: defineWorld({
      homeNodeId: "home",
      nodes: [node("home", { name: "Base" }), node("rocky", { name: "Rocky", role: "repeater" })],
      contacts: [contact("Rocky", "rocky")],
    }),
    scenario: traffic.burst({ from: "rocky", count: 3, within: "10s", seed: 11 }),
  });
  cleanups.push(() => h.cleanup());
  const http = await serveHttp({
    service: h.service,
    clock: h.clock,
    host: "127.0.0.1",
    port: 0,
    ...options,
  });
  cleanups.push(() => http.close());
  return { h, http };
}

async function connect(
  http: HttpServerHandle,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const client = new Client({ name: "http-test", version: "0.0.0" });
  // The client opens its event stream (a GET) in the background after connecting;
  // wait for it, so no test races it.
  let streamOpen = (): void => {};
  const opened = new Promise<void>((resolve) => (streamOpen = resolve));
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${http.port}/mcp`),
    {
      fetch: async (url, init) => {
        const res = await fetch(url, init);
        if (init?.method === "GET") streamOpen();
        return res;
      },
    },
  );
  await client.connect(transport as Parameters<Client["connect"]>[0]);
  await opened;
  cleanups.push(() => client.close());
  return { client, transport };
}

/** A bare `initialize` POST with chosen headers (`fetch` won't let us set `Host`). */
function post(
  http: HttpServerHandle,
  headers: Record<string, string>,
  path = "/mcp",
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: http.port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "raw", version: "0" },
        },
      }),
    );
  });
}

describe("serveHttp", () => {
  it("serves the same tools to several clients over one device connection", async () => {
    const { h, http } = await start();
    const a = await connect(http);
    const b = await connect(http);
    expect(http.sessionCount()).toBe(2);
    expect(a.transport.sessionId).not.toBe(b.transport.sessionId);

    const direct = await h.client.listTools();
    expect((await a.client.listTools()).tools).toEqual(direct.tools);

    await h.advance("12s");
    for (const { client } of [a, b]) {
      const res = await client.callTool({ name: "get_recent_traffic", arguments: {} });
      expect(res.isError).toBeFalsy();
      expect((res.structuredContent as { events: unknown[] }).events.length).toBeGreaterThan(0);
    }
  });

  it("sends live updates to every subscriber, and none to a client that did not subscribe", async () => {
    const { h, http } = await start();
    const clients = [await connect(http), await connect(http), await connect(http)];
    const counts = [0, 0, 0];
    clients.forEach(({ client }, i) =>
      client.setNotificationHandler(ResourceUpdatedNotificationSchema, () => {
        counts[i]!++;
      }),
    );
    await clients[0]!.client.subscribeResource({ uri: TRAFFIC_LIVE_URI });
    await clients[1]!.client.subscribeResource({ uri: TRAFFIC_LIVE_URI });

    await h.advance("12s");
    await vi.waitFor(() => expect(counts).toEqual([3, 3, 0]));
  });

  it("stops listening to traffic when a session ends", async () => {
    const { h, http } = await start();
    const removed = vi.fn();
    const onTraffic = h.service.onTraffic.bind(h.service);
    vi.spyOn(h.service, "onTraffic").mockImplementation((cb) => {
      const remove = onTraffic(cb);
      return () => {
        removed();
        remove();
      };
    });
    const { client, transport } = await connect(http);
    await client.subscribeResource({ uri: TRAFFIC_LIVE_URI });

    await transport.terminateSession();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(http.sessionCount()).toBe(0);
  });

  it("drops a session left idle, but not one with an open stream", async () => {
    const { h, http } = await start({ sessionIdleTimeout: "5m" });
    // `post` opens a session and never holds a stream; `connect` keeps one open.
    expect(await post(http, {})).toBe(200);
    await connect(http);
    expect(http.sessionCount()).toBe(2);

    await vi.waitFor(async () => {
      await h.advance("6m");
      expect(http.sessionCount()).toBe(1);
    });
    await h.advance("1h");
    expect(http.sessionCount()).toBe(1);
  });

  it("answers 404 for an unknown session, so the client initializes again", async () => {
    const { http } = await start();
    expect(await post(http, { "mcp-session-id": "gone" })).toBe(404);
  });

  it("answers 404 on any other path", async () => {
    const { http } = await start();
    expect(await post(http, {}, "/")).toBe(404);
  });

  it.each([
    ["a foreign Host", { host: "evil.example" }, 403],
    ["a foreign Origin", { origin: "http://evil.example" }, 403],
    ["an opaque Origin", { origin: "null" }, 403],
    ["a malformed Host", { host: "a b" }, 403],
    ["localhost with a port", { host: "localhost:3000" }, 200],
    ["IPv6 loopback", { host: "[::1]:3000" }, 200],
    ["a local Origin", { origin: "http://localhost:5173" }, 200],
    ["an allowed name", { host: "mcp.example:443" }, 200],
  ])("checks headers against rebinding: %s", async (_name, headers, status) => {
    const { http } = await start({ allowedHosts: ["MCP.example"] });
    expect(await post(http, headers as Record<string, string>)).toBe(status);
    expect(http.sessionCount()).toBe(status === 200 ? 1 : 0);
  });

  it("does not keep a session for a request that is not an initialize", async () => {
    const { http } = await start();
    const res = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
    expect(http.sessionCount()).toBe(0);
  });

  it("rejects when the port is taken", async () => {
    const { h, http } = await start();
    await expect(
      serveHttp({ service: h.service, clock: h.clock, host: "127.0.0.1", port: http.port }),
    ).rejects.toThrow(/EADDRINUSE/);
  });
});
