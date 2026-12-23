/**
 * The lab gate, driven the way a gateway drives it: MCP 2026-07-28 requests
 * against its fetch handler, over the sim-backed service.
 */
import { channel, contact, defineWorld, node } from "@dpup/meshcore-sim";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createGate, TOOLS } from "../src/lab/gate.js";
import type { Gate } from "../src/lab/gate.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
  const h = await makeSimServer({
    world: defineWorld({
      homeNodeId: "home",
      nodes: [
        node("home", { name: "Observer" }),
        node("tdeck", { name: "TDeck" }),
        node("twin-a", { name: "Twin" }),
        node("twin-b", { name: "Twin" }),
        node("tree", { name: "Tree", role: "repeater" }),
      ],
      channels: [channel(0, "Public"), channel(3, "family", { kind: "private" })],
      contacts: [
        contact("TDeck", "tdeck"),
        contact("Twin", "twin-a"),
        contact("Twin", "twin-b"),
        contact("Tree", "tree"),
      ],
    }),
  });
  cleanups.push(() => h.cleanup());
  const log: string[] = [];
  const gate = await createGate({ service: h.service, clock: h.clock, log: (l) => log.push(l) });
  cleanups.push(() => gate.close());
  const dm = vi.spyOn(h.meshClient, "sendTextMessage");
  const broadcast = vi.spyOn(h.meshClient, "sendChannelTextMessage");
  const nothingSent = () => {
    expect(dm).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  };
  return { h, gate, log, dm, broadcast, nothingSent };
}

type Json = Record<string, any>;
const FORMS = { elicitation: { form: {} } };

async function rpc(
  gate: Gate,
  method: string,
  params: Json,
  capabilities: Json = FORMS,
): Promise<Json> {
  const version = "2026-07-28";
  const res = await gate.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        "mcp-method": method,
        ...(typeof params["name"] === "string" ? { "mcp-name": params["name"] } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": capabilities,
          },
        },
      }),
    }),
  );
  return (await res.json()) as Json;
}

const call = (gate: Gate, name: string, args: Json, extra: Json = {}, capabilities?: Json) =>
  rpc(gate, "tools/call", { name, arguments: args, ...extra }, capabilities);

const answer = (asked: Json, action = "accept") => ({
  requestState: asked.result.requestState,
  inputResponses: { confirm: action === "accept" ? { action, content: {} } : { action } },
});

const question = (asked: Json): string => {
  expect(asked.result?.resultType).toBe("input_required");
  return asked.result.inputRequests.confirm.params.message;
};

const errorText = (res: Json): string => {
  expect(res.result?.isError).toBe(true);
  return res.result.content[0].text;
};

const keyOf = async (h: SimServer, name: string) =>
  (await h.service.surveyMesh()).contacts.filter((c) => c.name === name).map((c) => c.publicKey);

describe("lab gate", () => {
  it("offers exactly the listed tools, and no resources or prompts", async () => {
    const { gate } = await start();
    const { result } = await rpc(gate, "tools/list", {});
    expect(result.tools.map((t: Json) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());
    expect((await rpc(gate, "resources/list", {})).error).toBeDefined();
    expect((await rpc(gate, "resources/read", { uri: "meshcore://channels" })).error).toBeDefined();
    expect((await rpc(gate, "prompts/list", {})).error).toBeDefined();
  });

  it.each(["admin", "get_node_config", "set_channel", "set_credential", "toString"])(
    "does not run %s, which the list leaves out",
    async (name) => {
      const { gate } = await start();
      expect(errorText(await call(gate, name, { node: "Tree" }))).toMatch(/no tool/);
    },
  );

  it("runs a read tool without asking", async () => {
    const { gate } = await start();
    const { result } = await call(gate, "survey_mesh", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.home.name).toBe("Observer");
  });

  it("leaves out where a node is", async () => {
    const { h, gate } = await start();
    const real = await h.service.nodeHealth();
    vi.spyOn(h.service, "nodeHealth").mockResolvedValue({
      ...real,
      location: { lat: 12.3456, lon: 65.4321 },
    });
    const inner = await h.client.callTool({ name: "get_node_health", arguments: {} });
    expect(JSON.stringify(inner)).toContain("12.3456");
    const res = await call(gate, "get_node_health", {});
    expect(res.result.structuredContent.node).toBe("Observer");
    expect(JSON.stringify(res)).not.toMatch(/12\.3456|65\.4321|location"/);
  });

  it("leaves raw packets out of recent traffic", async () => {
    const { h, gate } = await start();
    const event = { at: h.clock.now(), decryptVerified: true, direction: "in" as const };
    vi.spyOn(h.service, "recentTraffic").mockReturnValue([
      { ...event, id: "1", kind: "raw", snr: 5 },
      { ...event, id: "2", kind: "channel", channelIdx: 0, text: "hello" },
      { ...event, id: "3", kind: "raw", snr: 6 },
    ]);
    const { result } = await call(gate, "get_recent_traffic", {});
    expect(result.structuredContent).toMatchObject({ count: 1, events: [{ id: "2" }] });
    expect(result.content[0].text).toMatch(/^1 event\(s\):\n.*"hello"$/);
  });

  it("asks before a send, and sends once on yes", async () => {
    const { h, gate, log, dm, nothingSent } = await start();
    const args = { target: "TDeck", text: "hello there" };
    const asked = await call(gate, "send_message", args);
    expect(question(asked)).toBe("**To:** TDeck\n**Subject:** hello there");
    nothingSent();

    const done = await call(gate, "send_message", args, answer(asked));
    expect(done.result.isError).toBeFalsy();
    expect(done.result.structuredContent).toMatchObject({
      contact: "TDeck",
      publicKey: (await keyOf(h, "TDeck"))[0],
      text: "hello there",
    });
    expect(dm).toHaveBeenCalledTimes(1);

    const again = await call(gate, "send_message", args, answer(asked));
    expect(errorText(again)).toMatch(/not valid/);
    expect(dm).toHaveBeenCalledTimes(1);
    expect(log.join()).not.toContain("hello");
  });

  it.each(["decline", "cancel"])("sends nothing on %s, and a later yes is too late", async (no) => {
    const { gate, nothingSent } = await start();
    const args = { target: "TDeck", text: "hi" };
    const asked = await call(gate, "send_message", args);
    expect(errorText(await call(gate, "send_message", args, answer(asked, no)))).toMatch(
      /did not confirm/,
    );
    errorText(await call(gate, "send_message", args, answer(asked)));
    nothingSent();
  });

  it("sends what was shown, whatever the retry says", async () => {
    const { gate, dm, broadcast } = await start();
    const asked = await call(gate, "send_message", { target: "TDeck", text: "shown" });
    const done = await call(
      gate,
      "send_message",
      { target: "#Public", text: "swapped" },
      answer(asked),
    );
    expect(done.result.structuredContent).toMatchObject({ contact: "TDeck", text: "shown" });
    expect(dm).toHaveBeenCalledTimes(1);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("does not accept a yes for another tool, a forged state, or an answer with no question", async () => {
    const { gate, nothingSent } = await start();
    const args = { target: "TDeck", text: "hi" };
    const clock = await call(gate, "sync_clock", { node: "Tree" });
    expect(errorText(await call(gate, "send_message", args, answer(clock)))).toMatch(/not valid/);

    const asked = await call(gate, "send_message", args);
    const forged = answer(asked);
    forged.requestState = `${forged.requestState.slice(0, -4)}AAAA`;
    expect((await call(gate, "send_message", args, forged)).error).toBeDefined();

    const { inputResponses } = answer(asked);
    question(await call(gate, "send_message", args, { inputResponses }));
    nothingSent();
  });

  it("does not accept a yes after the question expired", async () => {
    const { gate, nothingSent } = await start();
    const args = { target: "TDeck", text: "hi" };
    const asked = await call(gate, "send_message", args);
    vi.useFakeTimers({ now: Date.now() + 181_000, toFake: ["Date"] });
    expect((await call(gate, "send_message", args, answer(asked))).error).toBeDefined();
    nothingSent();
  });

  it.each([
    ["no elicitation", {}],
    ["links only", { elicitation: { url: {} } }],
  ])("refuses a client that cannot show the form: %s", async (_name, capabilities) => {
    const { gate, nothingSent } = await start();
    const res = await call(
      gate,
      "send_message",
      { target: "TDeck", text: "hi" },
      {},
      capabilities,
    );
    expect(errorText(res)).toMatch(/cannot show/);
    nothingSent();
  });

  it("refuses an older client, which has no such form", async () => {
    const { gate, nothingSent } = await start();
    const res = await gate.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "send_message", arguments: { target: "TDeck", text: "hi" } },
        }),
      }),
    );
    expect(await res.text()).toMatch(/cannot show/);
    nothingSent();
  });

  it("says plainly when a message goes to a whole channel", async () => {
    const { gate, dm, broadcast } = await start();
    for (const target of ["#Public", "#0", "0"]) {
      const asked = await call(gate, "send_message", { target, text: "hi all" });
      expect(question(asked)).toContain("**To:** everyone on channel Public");
    }
    const args = { target: "#family", text: "dinner" };
    await call(gate, "send_message", args, answer(await call(gate, "send_message", args)));
    expect(broadcast.mock.calls).toEqual([[3, "dinner"]]);
    expect(dm).not.toHaveBeenCalled();
  });

  it("does not guess between nodes, or fall back to a channel", async () => {
    const { h, gate } = await start();
    const keys = await keyOf(h, "Twin");
    const twins = errorText(await call(gate, "send_message", { target: "Twin", text: "hi" }));
    for (const key of keys) expect(twins).toContain(key);
    question(await call(gate, "send_message", { target: keys[1], text: "hi" }));

    for (const target of ["Nobody", "family", "#nope", "7", "abc"]) {
      errorText(await call(gate, "send_message", { target, text: "hi" }));
    }
    errorText(await call(gate, "send_message", { target: "TDeck", text: " " }));
  });

  it("keeps message text from posing as another field", async () => {
    const { gate } = await start();
    const asked = await call(gate, "send_message", {
      target: "TDeck",
      text: "a\n**To:** Somebody else",
    });
    expect(question(asked)).toBe("**To:** TDeck\n**Subject:** a To: Somebody else");
  });

  it("asks before a clock sync or an advert, naming the node", async () => {
    const { h, gate } = await start();
    const run = vi.spyOn(h.service, "runAdmin");
    expect(question(await call(gate, "sync_clock", { node: "Tree" }))).toBe("**To:** Tree");
    expect(question(await call(gate, "sync_clock", {}))).toBe("**To:** Observer");
    expect(question(await call(gate, "broadcast_advert", { node: "Tree", mode: "flood" }))).toBe(
      "**To:** Tree\n**Subject:** flood",
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("works with the official client, whose user is asked once", async () => {
    const { gate, dm } = await start();
    const client = new Client(
      { name: "official", version: "0" },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: { pin: "2026-07-28" } },
      },
    );
    const asked = vi.fn();
    client.setRequestHandler("elicitation/create", (request) => {
      asked(request.params.message);
      return { action: "accept", content: {} };
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: (url, init) => gate.fetch(new Request(url, init)),
      }),
    );
    cleanups.push(() => client.close());
    expect((await client.listTools()).tools).toHaveLength(Object.keys(TOOLS).length);
    const res = await client.callTool({
      name: "send_message",
      arguments: { target: "TDeck", text: "hi" },
    });
    expect(res.isError).toBeFalsy();
    expect(asked.mock.calls).toEqual([["**To:** TDeck\n**Subject:** hi"]]);
    expect(dm).toHaveBeenCalledTimes(1);
  });
});
