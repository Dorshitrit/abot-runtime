import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { confirmIssuedProvenance } from "../../runtime/command-sandbox/review/mac-document-write.js";
import { renamePosixReviewedFile } from "../../runtime/command-sandbox/review/rename-posix.js";
import { expect, test } from "vitest";
import { sameMacDocumentAttributes, macPermissionsSignature } from "../../runtime/command-sandbox/review/mac-document-attributes.js";

test("only an OS-issued extra provenance on a fresh witness may extend the exact original attributes", () => {
  const provenance = "com.apple.provenance";
  const encoding = "com.apple.TextEncoding";
  const original = new Map([[encoding, "01"]]);
  const candidate = new Map([...original, [provenance, "ab"]]);
  const issued = new Map([[provenance, "ab"]]);
  expect(sameMacDocumentAttributes(original, original, new Map())).toBe(true);
  expect(sameMacDocumentAttributes(original, candidate, issued)).toBe(true);
  expect(sameMacDocumentAttributes(original, candidate, new Map())).toBe(false);
  expect(sameMacDocumentAttributes(original, candidate, new Map([[provenance, "cd"]]))).toBe(false);
  expect(sameMacDocumentAttributes(new Map([...original, [provenance, "cd"]]), candidate, issued)).toBe(false);
  expect(sameMacDocumentAttributes(original, new Map([[provenance, "ab"]]), issued)).toBe(false);
  expect(sameMacDocumentAttributes(original, new Map([...candidate, ["extra", "cd"]]), issued)).toBe(false);
});

test("a non-inheritable deny-delete entry on the containing folder grants no access to a private replacement", () => {
  const dir = "drwx------+ 10 501 20 - 320 Dec 10 18:29 folder\n";
  const restriction = " 0: ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C deny delete\n";
  expect(macPermissionsSignature(dir + restriction, "parent")).toContain("deny delete");
  expect(() => macPermissionsSignature(dir + restriction, "scratch")).toThrow("sandbox_review_metadata");
  expect(() => macPermissionsSignature(dir + " 0: everyone allow write\n", "parent")).toThrow("sandbox_review_metadata");
  expect(() => macPermissionsSignature(dir + " 0: everyone inherited deny delete\n", "parent")).toThrow("sandbox_review_metadata");
  expect(() => macPermissionsSignature(dir + restriction + " 1: everyone allow write\n", "parent")).toThrow("sandbox_review_metadata");
});

test.runIf(process.platform === "darwin")("the native writer rejects changes made after its initial inspection", async () => {
  const root = await mkdtemp(join(tmpdir(), "abot-native-document-"));
  try {
    const stage = join(root, "private");
    const original = join(root, "original");
    await mkdir(stage, {mode: 0o700});
    await writeFile(join(stage, "replacement"), "candidate");
    await writeFile(original, "before");
    const parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
    const scratch = await open(stage, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const publish = (confirm: () => Promise<void>) => renamePosixReviewedFile(scratch.fd, parent.fd,
        "replacement", "original", false, confirm, undefined, "guard-document");
      expect(await publish(() => writeFile(original, "concurrent edit"))).toBe(false);
      expect(await readFile(original, "utf8")).toBe("concurrent edit");
      expect(await publish(async () => {})).toBe(true);
      expect(await readFile(original, "utf8")).toBe("candidate");
    } finally { await Promise.all([scratch.close(), parent.close()]); }
  } finally { await rm(root, {recursive: true, force: true}); }
});

// The real serializer runs this trusted function under CommonJS. Simulate the OS issuing
// provenance between fixed inode observations without depending on the host's timing.
function simulateWitness(samples: {hex?: string; changeTime?: boolean; replaceName?: boolean}[]) {
  let version = 1n, reads = 0, removed = false, closed = false, namedInode = 2n;
  let attribute: string | undefined;
  const stat = (ino: bigint) => ({isFile: () => true, ino, dev: 1n, birthtimeNs: 1n, ctimeNs: version,
    uid: 501n, gid: 20n, nlink: 1n, size: 0n, mode: 0o100600n});
  const modules = new Map<string, object>([
    ["node:fs", {openSync: () => 4, fstatSync: (fd: number) => stat(BigInt(fd === 4 ? 2 : 1)),
      lstatSync: () => stat(namedInode), unlinkSync: () => { removed = true; }, closeSync: () => { closed = true; }}],
    ["node:crypto", {randomUUID: () => "fixture"}],
    ["node:child_process", {execFileSync: (_exe: string, args: string[]) => {
      if (args[0] !== "-s") return attribute;
      const sample = samples[reads++];
      if (!sample) throw new Error("unexpected observation");
      attribute = sample.hex;
      if (sample.changeTime) version++;
      if (sample.replaceName) namedInode++;
      return attribute === undefined ? "" : "com.apple.provenance\n";
    }}],
  ]);
  const task = runInNewContext(`(${confirmIssuedProvenance.toString()})`, {
    require: (name: string) => modules.get(name), process: {getuid: () => 501},
    __name: (fn: unknown) => fn, setTimeout: (fn: () => void) => fn(),
  }) as typeof confirmIssuedProvenance;
  return {check: () => task("ab"), result: () => ({reads, removed, closed})};
}

test("accepts two identical observations only after the independent witness is stable", async () => {
  const stable = simulateWitness([{hex: "ab"}, {hex: "ab"}]);
  await expect(stable.check()).resolves.toBe(true);
  expect(stable.result()).toEqual({reads: 2, removed: true, closed: true});
  const delayed = simulateWitness([{}, {hex: "ab", changeTime: true}, {hex: "ab"}, {hex: "ab"}]);
  await expect(delayed.check()).resolves.toBe(true);
  expect(delayed.result()).toEqual({reads: 4, removed: true, closed: true});
});

test("stable mismatched provenance is refused and missing or changing provenance remains unverified", async () => {
  const wrong = simulateWitness([{hex: "cd"}, {hex: "cd"}]);
  await expect(wrong.check()).resolves.toBe(false);
  for (const sample of [{hex: "ab", changeTime: true}, {}]) {
    const unstable = simulateWitness(Array.from({length: 5}, () => sample));
    await expect(unstable.check()).rejects.toThrow("sandbox_review_metadata_unverified");
    expect(unstable.result()).toEqual({reads: 5, removed: true, closed: true});
  }
  const replaced = simulateWitness([{hex: "ab"}, {hex: "ab", replaceName: true}]);
  await expect(replaced.check()).rejects.toThrow("sandbox_review_metadata_unverified");
  expect(replaced.result()).toEqual({reads: 2, removed: false, closed: true});
});
