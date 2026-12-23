/** Version-3 frames, as meshcore-proxy hands them out, over a real socket. */
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";

import { MeshCoreClient, TxtType } from "@dpup/meshcore-ts";
import { afterEach, describe, expect, it } from "vitest";

import { ProxyConnection, toV1Frame } from "../src/lab/connection.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ascii = (s: string, width = s.length): number[] => [
  ...Buffer.from(s.padEnd(width, "\0"), "latin1"),
];
const TIME = [1, 0, 0, 0];
const PREFIX = [0x27, 0xe3, 0x96, 0x7b, 0xf0, 0x1e];
/** The snr byte (-4) and the reserved pair that only version 3 has. */
const V3_EXTRA = [0xfc, 0, 0];
const CONTACT_REPLY = [16, ...V3_EXTRA, ...PREFIX, 0xff, TxtType.CliData, ...TIME, ...ascii("v1.19.0")];
const CHANNEL_MESSAGE = [17, ...V3_EXTRA, 3, 2, TxtType.Plain, ...TIME, ...ascii("hello")];
const DEVICE_INFO = [
  13, 14, 175, 40, 1, 2, 3, 4, // code, version, limits, pairing pin
  ...ascii("3 Dec 2026", 12),
  ...ascii("M5Stack Unit C6L", 40),
  ...ascii("v1.19.0", 20),
  0,
  1,
];

/** A radio that answers the handshake and hands out `inbox`, one per fetch. */
async function radio(inbox: number[][]): Promise<{ port: number; push(frame: number[]): void }> {
  let socket: Socket | undefined;
  const send = (frame: number[]): void =>
    void socket?.write(Uint8Array.of(0x3e, frame.length & 0xff, frame.length >> 8, ...frame));
  const server = createServer((s) => {
    socket = s;
    s.on("data", (data) => {
      for (let at = 0; at < data.length; ) {
        const length = data.readUInt16LE(at + 1);
        const command = data[at + 3];
        at += 3 + length;
        if (command === 22) send(DEVICE_INFO);
        if (command === 10) send(inbox.shift() ?? [10]);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    socket?.destroy();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, push: send };
}

describe("ProxyConnection", () => {
  it("delivers version-3 messages when told some are waiting", async () => {
    const { port, push } = await radio([CONTACT_REPLY, CHANNEL_MESSAGE]);
    const client = new MeshCoreClient(new ProxyConnection("127.0.0.1", port), {
      requestTimeoutMs: 1000,
      autoSync: true,
    });
    cleanups.push(() => client.close());
    const got = new Promise((resolve) => {
      const all: unknown[] = [];
      const add = (m: unknown): void => void (all.push(m) === 2 && resolve(all));
      client.on("contactMessage", add);
      client.on("channelMessage", add);
    });
    await client.connect();
    push([0x83]);
    expect(await got).toMatchObject([
      { pubKeyPrefix: "27e3967bf01e", txtType: TxtType.CliData, text: "v1.19.0" },
      { channelIdx: 3, pathLen: 2 },
    ]);
  });

  it("reads board and version without the padding", async () => {
    const { port } = await radio([]);
    const client = new MeshCoreClient(new ProxyConnection("127.0.0.1", port), {
      requestTimeoutMs: 1000,
      autoSync: true,
    });
    cleanups.push(() => client.close());
    await client.connect();
    expect(await client.deviceQuery()).toMatchObject({
      firmwareVer: 14,
      firmwareBuildDate: "3 Dec 2026",
      manufacturerModel: "M5Stack Unit C6L v1.19.0",
    });
  });

  it.each([[[7, ...CONTACT_REPLY.slice(4)]], [[8, 0, 1]], [[10]], [[16, 1]], [[13, 1, 2]], [[]]])(
    "leaves other frames alone: %j",
    (frame) => {
      expect([...toV1Frame(Uint8Array.from(frame))]).toEqual(frame);
    },
  );
});
