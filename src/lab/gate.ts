/**
 * Lab only (branch `lab`, not proposed upstream): a small front for the
 * unchanged {@link createServer} server.
 *
 * - Serves MCP 2026-07-28 over HTTP. A gateway such as Bifrost passes a
 *   server's question on to the caller only in that version, and the SDK the
 *   rest of this package uses (v1) stops at 2025-11-25.
 * - Offers only the tools in {@link TOOLS}. Everything else the inner server
 *   has (channel keys, credentials, radio settings, `admin`) is not reachable,
 *   and no resources or prompts are served.
 * - Anything that sends a message or changes a node asks a person
 *   first, every time. What runs is what the question showed: the resolved
 *   arguments travel in signed state, good for one use within a few minutes.
 *   A client that cannot show the question is refused.
 * - Trims two read results: a node's position is dropped (it is where someone
 *   lives), and so are raw packets, which bury the messages.
 */
import { randomBytes, randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  Server,
} from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ClientCapabilities,
  ListToolsResult,
  McpHttpHandler,
} from "@modelcontextprotocol/server";

import type { Clock } from "../clock.js";
import { digestRecentTraffic } from "../format.js";
import { createServer } from "../server.js";
import type { MeshService } from "../service/mesh-service.js";
import type { TrafficEvent } from "../service/traffic-buffer.js";
import { VERSION } from "../version.js";

type Args = Record<string, unknown>;

/** Every tool offered, and whether a person must confirm each call. */
export const TOOLS: Readonly<Record<string, "read" | "confirm">> = {
  get_node_health: "read",
  survey_mesh: "read",
  get_recent_traffic: "read",
  get_node_version: "read",
  get_node_board: "read",
  get_node_clock: "read",
  get_node_neighbors: "read",
  send_message: "confirm",
  sync_clock: "confirm",
  broadcast_advert: "confirm",
};

/** How long a question stays answerable. */
const ANSWER_SECONDS = 180;

/** The signed state: exactly what runs if the answer is yes. */
interface Pending {
  id: string;
  tool: string;
  args: Args;
}

/** A refusal whose text is meant for the calling agent. */
class GateError extends Error {}

function refuse(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** One line of a question. Callers' text must not be able to fake another field. */
function line(label: string, value: string): string {
  return `**${label}:** ${value.replace(/\*/g, "").replace(/\s+/g, " ").trim()}`;
}

/**
 * Turn a node name or key into the one contact it means. Names on a mesh are
 * free text anyone can advertise, so a name two nodes share is refused instead
 * of picking one.
 */
async function resolveNode(
  service: MeshService,
  ref: string,
): Promise<{ name: string; key: string }> {
  const { home, contacts } = await service.surveyMesh();
  const nodes = [home, ...contacts.filter((c) => c.publicKey !== home.publicKey)];
  const named = nodes.filter((n) => n.name === ref);
  const found =
    named.length > 0 || !/^[0-9a-f]{8,64}$/i.test(ref)
      ? named
      : nodes.filter((n) => n.publicKey.startsWith(ref.toLowerCase()));
  if (found.length > 1) {
    const keys = found.map((n) => n.publicKey).join(", ");
    throw new GateError(`More than one node matches "${ref}". Use a public key: ${keys}.`);
  }
  if (found[0] === undefined) {
    throw new GateError(
      `No node called "${ref}". Use the exact name from survey_mesh, a public key (8 or more ` +
        "hex digits), or #name for a channel.",
    );
  }
  return { name: found[0].name || found[0].publicKey, key: found[0].publicKey };
}

/** Pin down what a call would do, and word the question about it. */
async function prepare(
  service: MeshService,
  tool: string,
  args: Args,
): Promise<{ args: Args; message: string }> {
  if (tool === "send_message") {
    const { target, text } = args;
    if (typeof target !== "string" || typeof text !== "string" || text.trim() === "") {
      throw new GateError("send_message needs a `target` and a `text`.");
    }
    if (target.startsWith("#") || /^\d+$/.test(target)) {
      const ref = target.replace(/^#/, "");
      const channels = (await service.channels()).filter((c) => c.name !== "");
      const found = channels.filter((c) =>
        /^\d+$/.test(ref) ? c.channelIdx === Number(ref) : c.name === ref || c.name === `#${ref}`,
      );
      if (found.length !== 1 || found[0] === undefined) {
        const known = channels.map((c) => c.name).join(", ");
        throw new GateError(`No single channel matches "${target}". Channels: ${known}.`);
      }
      return {
        args: { ...args, target: String(found[0].channelIdx) },
        message: `${line("To", `everyone on channel ${found[0].name}`)}\n${line("Subject", text)}`,
      };
    }
    const node = await resolveNode(service, target);
    return {
      args: { ...args, target: node.key },
      message: `${line("To", node.name)}\n${line("Subject", text)}`,
    };
  }
  const ref = args["node"];
  const node =
    typeof ref === "string"
      ? await resolveNode(service, ref)
      : await service.surveyMesh().then(({ home }) => ({ name: home.name, key: undefined }));
  const mode = args["mode"];
  return {
    args: node.key === undefined ? args : { ...args, node: node.key },
    message:
      line("To", node.name) + (typeof mode === "string" ? `\n${line("Subject", mode)}` : ""),
  };
}

/** Drop what a calling agent should not get, or has no use for. */
function trim(result: CallToolResult, now: number): CallToolResult {
  const data = result.structuredContent as Record<string, unknown> | undefined;
  if (data === undefined) return result;
  if ("location" in data) {
    const { location: _location, ...rest } = data;
    return { ...result, structuredContent: rest };
  }
  if (Array.isArray(data["events"])) {
    const events = (data["events"] as TrafficEvent[]).filter((e) => e.kind !== "raw");
    return {
      ...result,
      content: [{ type: "text", text: digestRecentTraffic(events, now) }],
      structuredContent: { events, count: events.length },
    };
  }
  return result;
}

/** The running gate. */
export interface Gate {
  /** Web-standard request handler. */
  fetch: McpHttpHandler["fetch"];
  /** Close the handler and the inner server. */
  close(): Promise<void>;
}

/** Options for {@link createGate}. */
export interface CreateGateOptions {
  service: MeshService;
  clock: Clock;
  /** One line per confirmed or refused call: tool names only, never message text. */
  log?: (line: string) => void;
}

/** Put the gate in front of a fresh inner server over `service`. */
export async function createGate({ service, clock, log }: CreateGateOptions): Promise<Gate> {
  const innerServer = createServer({ service });
  const inner = new Client({ name: "lab-gate", version: VERSION });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await innerServer.connect(serverSide);
  await inner.connect(clientSide);

  const tools = (await inner.listTools()).tools.filter((tool) => Object.hasOwn(TOOLS, tool.name));
  const missing = Object.keys(TOOLS).filter((name) => !tools.some((tool) => tool.name === name));
  if (missing.length > 0) throw new Error(`The inner server has no tool ${missing.join(", ")}`);

  const codec = createRequestStateCodec<Pending>({
    key: randomBytes(32),
    ttlSeconds: ANSWER_SECONDS,
  });
  /** Questions already answered, by id, so one yes is one action. */
  const answered = new Map<string, number>();

  // `service` calls take no abort signal, so a cancelled call still finishes.
  const run = async (name: string, args: Args): Promise<CallToolResult> => {
    const result = await inner.callTool({ name, arguments: args }, undefined, {
      timeout: 120_000,
    });
    return trim(result as unknown as CallToolResult, clock.now());
  };

  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: "meshcore-lab", version: VERSION },
      { capabilities: { tools: {} }, requestState: { verify: codec.verify } },
    );
    server.setRequestHandler("tools/list", () => ({ tools }) as unknown as ListToolsResult);
    server.setRequestHandler("tools/call", async (request, ctx) => {
      const { name } = request.params;
      const args = request.params.arguments ?? {};
      const level = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
      if (level === undefined) return refuse(`There is no tool "${name}".`);
      if (level === "read") return run(name, args);

      const pending = ctx.mcpReq.requestState<Pending>();
      if (pending === undefined) {
        // The SDK types the envelope as `{}`; its keys are the wire's.
        const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
        const { elicitation } = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ??
          {}) as ClientCapabilities;
        const showsForms =
          elicitation !== undefined && (elicitation.form !== undefined || !elicitation.url);
        if (!showsForms) {
          log?.(`${name}: refused, the client cannot ask a person`);
          return refuse(
            `Nothing was done: ${name} needs a person to confirm it, and this client cannot ` +
              "show the question.",
          );
        }
        try {
          const { args: exact, message } = await prepare(service, name, args);
          return inputRequired({
            inputRequests: {
              confirm: inputRequired.elicit({
                mode: "form",
                message,
                requestedSchema: { type: "object", properties: {} },
              }),
            },
            requestState: await codec.mint({ id: randomUUID(), tool: name, args: exact }),
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          return refuse(`Nothing was done. ${reason}`);
        }
      }

      const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
      const now = clock.now();
      for (const [id, at] of answered) {
        if (now - at > 2 * ANSWER_SECONDS * 1000) answered.delete(id);
      }
      if (pending.tool !== name || answered.has(pending.id)) {
        log?.(`${name}: refused, answer already used or for another tool`);
        return refuse("Nothing was done: that confirmation is not valid for this call.");
      }
      answered.set(pending.id, now);
      if (answer.kind !== "elicit" || answer.action !== "accept") {
        log?.(`${name}: not confirmed`);
        return refuse("Nothing was done: the person did not confirm.");
      }
      log?.(`${name}: confirmed`);
      return run(name, pending.args);
    });
    return server;
  });

  return {
    fetch: handler.fetch,
    async close(): Promise<void> {
      await handler.close();
      await inner.close();
      await innerServer.close();
    },
  };
}
