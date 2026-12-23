/**
 * Lab only: a TCP companion connection that also reads what meshcore-proxy
 * sends. The proxy talks to the radio as a version-3 app and hands every client
 * the same frames, while meshcore.js reads only the version-1 message frames:
 * it drops the others as "unhandled", so messages and repeater replies never
 * arrive and each fetch times out.
 */
import { TCPConnection } from "@dpup/meshcore-ts";

const CONTACT_MSG_V3 = 16;
const CHANNEL_MSG_V3 = 17;
/** Codes 16 and 17 are the version-1 codes 7 and 8 with signal data added. */
const V3_CODE_OFFSET = 9;
const DEVICE_INFO = 13;

/** Where `RESP_CODE_DEVICE_INFO` holds the board name (40 bytes) and version (20). */
const MODEL_AT = 20;
const VERSION_AT = 60;
const DEVICE_INFO_V3_LENGTH = 80;

/**
 * Rewrite a version-3 frame as the version-1 frame meshcore.js reads; any other
 * frame is returned as it is.
 *
 * - Messages: `[code][snr][reserved x2]…` becomes `[code - 9]…`; the rest is
 *   the same in both versions (MeshCore, `companion_radio/MyMesh.cpp`).
 * - Device info: the board name and firmware version are fixed-width, padded
 *   with zeros. meshcore.js reads both, and what follows, as one string.
 */
export function toV1Frame(frame: Uint8Array): Uint8Array {
  const code = frame[0];
  if ((code === CONTACT_MSG_V3 || code === CHANNEL_MSG_V3) && frame.length >= 4) {
    return Uint8Array.of(code - V3_CODE_OFFSET, ...frame.subarray(4));
  }
  if (code === DEVICE_INFO && frame.length >= DEVICE_INFO_V3_LENGTH) {
    const text = (from: number, to: number): string =>
      new TextDecoder().decode(frame.subarray(from, to)).split("\0", 1)[0] ?? "";
    const name = `${text(MODEL_AT, VERSION_AT)} ${text(VERSION_AT, DEVICE_INFO_V3_LENGTH)}`;
    return Uint8Array.of(...frame.subarray(0, MODEL_AT), ...new TextEncoder().encode(name.trim()));
  }
  return frame;
}

/** meshcore-ts leaves this method out of its type for the class. */
interface FrameReader {
  onFrameReceived(frame: Uint8Array | number[]): void;
}
const FrameConnection = TCPConnection as unknown as new (
  host: string,
  port: number,
) => TCPConnection & FrameReader;

/** {@link TCPConnection}, reading version-3 frames too. */
export class ProxyConnection extends FrameConnection {
  override onFrameReceived(frame: Uint8Array | number[]): void {
    super.onFrameReceived(toV1Frame(Uint8Array.from(frame)));
  }
}
