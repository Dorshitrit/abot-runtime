import type { Readable, Writable } from "node:stream";

export type Frame = Record<string, unknown>;
const maxLine = 3 * 1024 * 1024;

export async function writeFrame(output: Writable, frame: Frame): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(frame) + "\n");
  if (bytes.length > maxLine) throw new Error("sandbox_bridge_frame_limit");
  await new Promise<void>((resolve, reject) => output.write(bytes, error => error ? reject(error) : resolve()));
}

/** Lines are bounded before JSON or UTF-8 decoding, including across pipe chunk boundaries. */
export async function* readFrames(input: Readable, limit: number): AsyncGenerator<Frame> {
  let pieces: Buffer[] = [], size = 0, total = 0;
  for await (const value of input) {
    const data = Buffer.from(value);
    total += data.length;
    if (total > limit) throw new Error("sandbox_bridge_byte_limit");
    let start = 0;
    while (start < data.length) {
      const end = data.indexOf(10, start);
      const part = data.subarray(start, end < 0 ? data.length : end);
      size += part.length;
      if (size >= maxLine) throw new Error("sandbox_bridge_frame_limit");
      pieces.push(part);
      if (end < 0) break;
      const frame: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(pieces, size)));
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new Error("sandbox_bridge_frame_invalid");
      pieces = []; size = 0; start = end + 1;
      yield frame as Frame;
    }
  }
  if (size) throw new Error("sandbox_bridge_truncated");
}

export function decodeData(value: unknown, max: number): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4) throw new Error("sandbox_bridge_data_invalid");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > max || bytes.toString("base64") !== value) throw new Error("sandbox_bridge_data_invalid");
  return bytes;
}
