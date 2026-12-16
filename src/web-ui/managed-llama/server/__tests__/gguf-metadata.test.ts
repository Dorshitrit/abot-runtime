import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import * as hostFiles from "../../host-files.js";
import { inspectGguf } from "../gguf-metadata.js";
import { ggufBytes, privateRoot } from "./fixtures.js";

let root: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

function u64(value: number) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

// GGUF array (type 9) of strings (type 8), optionally followed by a retained field.
function tokenizer(count: number, entries: Buffer, withContext = false) {
  const header = ggufBytes([]);
  header.writeBigUInt64LE(withContext ? 2n : 1n, 16);
  const key = Buffer.from("tokenizer.ggml.tokens");
  const context = withContext ? ggufBytes([["llama.context_length", 32768]]).subarray(24) : Buffer.alloc(0);
  return Buffer.concat([header, u64(key.length), key, Buffer.from([9, 0, 0, 0, 8, 0, 0, 0]), u64(count), entries, context]);
}

async function fixture(data: Buffer) {
  root = await privateRoot();
  const path = join(root, "tokens.gguf");
  await writeFile(path, data);
  return path;
}

test("tokenizer arrays use bounded block reads and preserve the field after a split length prefix", async () => {
  // The second prefix straddles 64 KiB. Its value extends past another block.
  const entries = Buffer.concat([u64(65523), Buffer.alloc(65523), u64(70000), Buffer.alloc(70000), Buffer.alloc(9000 * 8)]);
  const metadata = tokenizer(9002, entries, true);
  const path = await fixture(Buffer.concat([metadata, Buffer.alloc(65536)]));
  const file = await hostFiles.openManagedRead(path);
  const reads = vi.spyOn(file, "read");
  vi.spyOn(hostFiles, "openManagedRead").mockResolvedValueOnce(file);
  expect((await inspectGguf(path)).metadata).toEqual({ "llama.context_length": 32768 });
  const calls: unknown[][] = reads.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.length).toBeLessThan(50);
  for (const [, , length, offset] of calls) expect(Number(offset) + Number(length)).toBeLessThanOrEqual(metadata.length);
});

test("empty tokenizer arrays leave the next metadata key intact", async () => {
  const path = await fixture(tokenizer(0, Buffer.alloc(0), true));
  expect((await inspectGguf(path)).metadata).toEqual({ "llama.context_length": 32768 });
});

test.each([
  ["truncated length", Buffer.alloc(7)],
  ["truncated string", Buffer.concat([u64(2), Buffer.alloc(1)])],
  ["unsafe length", Buffer.alloc(8, 255)],
] as const)("rejects a %s following a full block of empty tokens", async (_, tail) => {
  const path = await fixture(tokenizer(8193, Buffer.concat([Buffer.alloc(8192 * 8), tail])));
  await expect(inspectGguf(path)).rejects.toMatchObject({ code: "invalid_gguf_metadata" });
});
