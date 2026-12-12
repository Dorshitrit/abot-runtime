import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { DirectoryAuthorityError } from "../../../shared/directory-authority/errors.js";

const provenance = "com.apple.provenance";
const encoding = "com.apple.TextEncoding";
const supported = new Set([encoding, "com.apple.lastuseddate#PS", "com.apple.macl", provenance]);

export function requirePreservableMetadata(condition: unknown): asserts condition {
  if (!condition) throw new DirectoryAuthorityError("sandbox_review_metadata", "sandbox_review_metadata");
}

/** The OS clones xattrs between held FDs. No project-supplied command or attribute value is executed. */
export async function copyMacDocumentAttributes(source: FileHandle, candidate: FileHandle, signal?: AbortSignal) {
  const script = 'ObjC.bindFunction("fcopyfile",["int",["int","int","void *","uint32"]]);' +
    'if ($.fcopyfile(3,4,null,4)!==0) throw Error("copy failed");'; // COPYFILE_XATTR
  await observeMacMetadata("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], [source.fd, candidate.fd], signal);
}

export async function observeMacMetadata(executable: string, args: string[], descriptors: number[], signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(2500);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  const child = spawn(executable, args, {cwd: "/", env: {LC_ALL: "C"}, signal: deadline, killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore", ...descriptors]});
  const chunks: Buffer[] = [];
  let bytes = 0;
  const code = await new Promise<number | null>(resolve => {
    child.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 8192) chunks.push(chunk);
      else child.kill("SIGKILL");
    });
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  signal?.throwIfAborted();
  if (code !== 0 || bytes > 8192) throw new Error("sandbox_review_metadata_unverified");
  return Buffer.concat(chunks).toString("utf8");
}

/** An effective grant or an inheritable ACL in the parent would invalidate private staging. */
export function macPermissionsSignature(listing: string, kind: "file" | "scratch" | "parent", expectedFlags: 0 | 64 = 0): string {
  const [record, ...acl] = listing.trimEnd().split("\n");
  const [mode, , , , flags] = record.trim().split(/\s+/u);
  requirePreservableMetadata(flags === "-" || (kind === "file" && expectedFlags === 64 && flags === "tracked"));
  if (kind === "parent" && acl.length === 1 && /^d[rwx-]{9}[+@]$/u.test(mode) &&
      /^\s*0:\s+[^\s]+ deny delete$/u.test(acl[0])) return mode + acl[0];
  requirePreservableMetadata(!acl.length && (kind === "file" ? /^-[rwx-]{9}@?$/u : /^d[rwx-]{9}@?$/u).test(mode));
  return mode;
}

export async function requirePlainMacPermissions(path: string, kind: "file" | "scratch" | "parent", signal?: AbortSignal, expectedFlags: 0 | 64 = 0) {
  const [listing, rawFlags] = await Promise.all([
    observeMacMetadata("/bin/ls", ["-ldBneO", path], [], signal),
    observeMacMetadata("/usr/bin/stat", ["-f", "%f", path], [], signal),
  ]);
  if (!/^[0-9]+\n$/u.test(rawFlags)) throw new Error("sandbox_review_metadata_unverified");
  requirePreservableMetadata(rawFlags === String(expectedFlags) + "\n");
  return macPermissionsSignature(listing, kind, expectedFlags);
}

async function macDocumentAttributeNames(handle: FileHandle, signal?: AbortSignal, path = "/dev/fd/3"): Promise<string[]> {
  // The Darwin fd device forwards xattr requests to the pinned vnode. Raw values stay host-private.
  const listing = await observeMacMetadata("/usr/bin/xattr", ["-s", path], [handle.fd], signal);
  if (!listing) return [];
  requirePreservableMetadata(listing.endsWith("\n"));
  const names = listing.slice(0,-1).split("\n");
  requirePreservableMetadata(names.every(name => supported.has(name)) && new Set(names).size === names.length);
  return names;
}

async function macDocumentAttribute(handle: FileHandle, name: string, signal?: AbortSignal, path = "/dev/fd/3") {
  const raw = await observeMacMetadata("/usr/bin/xattr", ["-psx", name, path], [handle.fd], signal);
  const hex = raw.replace(/\s+/gu, "").toLowerCase();
  requirePreservableMetadata(/^(?:[0-9a-f]{2})+$/u.test(hex));
  if (name === encoding) {
    const declared = Buffer.from(hex, "hex").toString("utf8");
    requirePreservableMetadata(/^utf-8(?:;134217984)?$/iu.test(declared));
  }
  return hex;
}

/** Panel inspection needs encoding compatibility, never values of access or provenance attributes. */
export async function inspectMacDocumentEncoding(handle: FileHandle, signal?: AbortSignal) {
  const names = await macDocumentAttributeNames(handle, signal);
  if (names.includes(encoding)) await macDocumentAttribute(handle, encoding, signal);
}

export async function macDocumentAttributes(handle: FileHandle, signal?: AbortSignal, path = "/dev/fd/3"): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const name of await macDocumentAttributeNames(handle, signal, path)) {
    result.set(name, await macDocumentAttribute(handle, name, signal, path));
  }
  return result;
}

export function sameMacDocumentAttributes(original: ReadonlyMap<string, string>, candidate: ReadonlyMap<string, string>,
  witness: ReadonlyMap<string, string>): boolean {
  for (const [key, value] of original) if (candidate.get(key) !== value) return false;
  if (candidate.size === original.size) return true;
  if (candidate.size !== original.size + 1 || original.has(provenance)) return false;
  const issued = witness.get(provenance);
  return Boolean(issued) && candidate.get(provenance) === issued;
}
