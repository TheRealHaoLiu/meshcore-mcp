#!/usr/bin/env node
/**
 * Lab only: the container's entrypoint. Settings are the stock server's
 * (`MESHCORE_HOST`, …) plus `LAB_LISTEN_PORT` (default 3004) and
 * `LAB_ALLOWED_HOSTS` (comma-separated `Host` names besides loopback).
 *
 * Always listens on 127.0.0.1 and has no login of its own: the reverse proxy
 * in front checks the caller.
 */
import { createServer as createHttpServer } from "node:http";

import { MeshCoreClient } from "@dpup/meshcore-ts";
import {
  hostHeaderValidation,
  localhostOriginValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";

import { SystemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { MeshService } from "../service/mesh-service.js";
import { InMemoryCredentialStore } from "../store/credential-store.js";
import { oneAtATime, ProxyConnection } from "./connection.js";
import { createGate } from "./gate.js";

const log = (text: string): void => void process.stderr.write(`meshcore-lab: ${text}\n`);

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.transport.kind !== "tcp") throw new Error("set MESHCORE_HOST");
  const { host, port } = config.transport;
  const listenPort = Number(process.env["LAB_LISTEN_PORT"] ?? "3004");
  const allowedHosts = (process.env["LAB_ALLOWED_HOSTS"] ?? "").split(",").filter(Boolean);

  const clock = new SystemClock();
  const client = new MeshCoreClient(new ProxyConnection(host, port), {
    requestTimeoutMs: config.requestTimeoutMs,
    autoSync: true,
  });
  oneAtATime(client, clock);
  const service = new MeshService(client, clock, {
    credentials: config.credentials,
    credentialStore: new InMemoryCredentialStore(),
    trafficCapacity: config.trafficCapacity,
    adminReplyTimeoutMs: config.adminReplyTimeoutMs,
  });
  const gate = await createGate({ service, clock, log });

  const handle = toNodeHandler(gate);
  const checkHost = hostHeaderValidation(["localhost", "127.0.0.1", ...allowedHosts]);
  const checkOrigin = localhostOriginValidation();
  const http = createHttpServer((req, res) => {
    if (!checkHost(req, res) || !checkOrigin(req, res)) return;
    if ((req.url ?? "").split("?")[0] !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    void handle(req, res);
  });
  http.on("error", (err) => {
    log(`cannot listen: ${err.message}`);
    process.exit(1);
  });
  http.listen(listenPort, "127.0.0.1", () => log(`listening on 127.0.0.1:${listenPort}`));

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      http.close();
      http.closeAllConnections();
      void Promise.allSettled([service.stop(), gate.close()]).then(() => process.exit(0));
    });
  }

  // The radio may be away at start; the service keeps retrying and tool calls
  // report the device error meanwhile.
  await service.start().then(
    () => log("device connected"),
    (err: unknown) => log(`device not reachable yet (${String(err)})`),
  );
}

main().catch((err: unknown) => {
  log(`failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
