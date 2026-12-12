import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import * as hostFs from "node:fs/promises";
import { join } from "node:path";
import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/index.js";
import { createMacDirectoryWorker } from "./mac-directory-worker.js";
import { capturedIdentity, sameDirectoryIdentity, workspaceLimits,
  type DirectoryRequest, type WorkspaceEntry, type WorkspaceIdentity } from "./contracts.js";

export type ReadInput = { name: string; identity: WorkspaceIdentity };
export type ReadResult = { name: string; data?: string; omission?: "linked" | "special" };
export type Packet = { entries?: WorkspaceEntry[]; files?: ReadResult[]; directoriesOnly?: boolean };
type Input = { prefix: string; list?: true; reads?: ReadInput[]; maxEntries: number; maxFile: number; linuxMount?: string; directoriesOnly?: boolean };

async function mountId(fd: number): Promise<string> {
  const info = await readFile("/proc/self/fdinfo/" + fd, "utf8");
  const id = /^mnt_id:\s*(\d+)$/mu.exec(info)?.[1];
  if (!id) throw new Error("sandbox_workspace_mount_unavailable");
  return id;
}

export async function workspaceLinuxMount(root: string, expected: WorkspaceIdentity): Promise<string | undefined> {
  if (process.platform !== "linux") return;
  const handle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!sameDirectoryIdentity(capturedIdentity(await handle.stat({ bigint: true })), expected)) throw new Error("sandbox_workspace_changed");
    return await mountId(handle.fd);
  } finally { await handle.close(); }
}

/** This trusted function is also serialized into the existing verified-cwd helper on macOS. */
async function accessDirectory(input: Input, host?: {
  fs: typeof hostFs; flags: typeof constants; pathJoin: typeof join;
}): Promise<Packet> {
  const fs: typeof hostFs = host?.fs ?? require("node:fs/promises");
  const flags: typeof constants = host?.flags ?? require("node:fs").constants;
  const pathJoin: typeof join = host?.pathJoin ?? require("node:path").join;
  function identity(s: import("node:fs").BigIntStats): WorkspaceIdentity {
    return { device: s.dev.toString(), inode: s.ino.toString(), birthtimeNs: s.birthtimeNs.toString(),
      mtimeNs: s.mtimeNs.toString(), ctimeNs: s.ctimeNs.toString(), size: Number(s.size),
      mode: Number(s.mode & 511n), links: Number(s.nlink) };
  }
  if (input.list) {
    const entries: WorkspaceEntry[] = [];
    const dir = await fs.opendir(input.prefix);
    let count = 0;
    for await (const dirent of dir) {
      if (++count > input.maxEntries) throw new Error("sandbox_workspace_entry_limit");
      if (input.directoriesOnly) {
        if (!dirent.isDirectory() || dirent.name.toLowerCase() === ".git") return {directoriesOnly: false};
        continue;
      }
      const stat = await fs.lstat(pathJoin(input.prefix, dirent.name), { bigint: true });
      const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "special";
      entries.push({ name: dirent.name, kind, identity: identity(stat) });
    }
    return input.directoriesOnly ? {directoriesOnly: true} : {entries};
  }
  const files: ReadResult[] = [];
  for (const item of input.reads ?? []) {
    if (!item.name || item.name === "." || item.name === ".." || item.name.includes("/") || item.name.includes("\\"))
      throw new Error("sandbox_workspace_entry_name");
    const fd = await fs.open(pathJoin(input.prefix, item.name), flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | flags.O_NOCTTY);
    try {
      const before = await fd.stat({ bigint: true });
      const initial = identity(before);
      if (input.linuxMount) {
        const info = await fs.readFile("/proc/self/fdinfo/" + fd.fd, "utf8");
        if (/^mnt_id:\s*(\d+)$/mu.exec(info)?.[1] !== input.linuxMount) throw new Error("sandbox_workspace_mount_changed");
      }
      if (!before.isFile() || JSON.stringify(initial) !== JSON.stringify(item.identity)) throw new Error("sandbox_workspace_changed");
      if (before.nlink !== 1n) throw new Error("sandbox_workspace_changed");
      if (initial.size > input.maxFile) throw new Error("sandbox_workspace_file_limit");
      const bytes = Buffer.alloc(initial.size);
      let position = 0;
      while (position < bytes.length) {
        const read = await fd.read(bytes, position, bytes.length - position, position);
        if (!read.bytesRead) throw new Error("sandbox_workspace_changed");
        position += read.bytesRead;
      }
      if (JSON.stringify(identity(await fd.stat({ bigint: true }))) !== JSON.stringify(initial)) throw new Error("sandbox_workspace_changed");
      files.push({ name: item.name, data: bytes.toString("base64") });
    } finally { await fd.close(); }
  }
  return { files };
}

type MacPacketRunner = (directoryPath: string, identity: WorkspaceIdentity, input: Input) => Promise<Packet>;

async function posixDirectoryPacket(request: DirectoryRequest, reads?: ReadInput[], run?: MacPacketRunner): Promise<Packet> {
  request.signal.throwIfAborted();
  if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_DIRECTORY !== "number" ||
      typeof constants.O_NONBLOCK !== "number") throw new Error("sandbox_workspace_authority_unavailable");
  const directoryPath = join(request.sourceRoot, request.relative);
  const handle = await open(directoryPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const assertDirectory = async () => {
      const actual = await handle.stat({ bigint: true });
      if (!actual.isDirectory() || !sameDirectoryIdentity(capturedIdentity(actual), request.identity)) {
        throw new Error("sandbox_workspace_changed");
      }
    };
    await assertDirectory();
    if (request.linuxMount && await mountId(handle.fd) !== request.linuxMount) throw new Error("sandbox_workspace_mount_changed");
    const input: Input = { prefix: process.platform === "linux" ? "/proc/self/fd/" + handle.fd : ".",
      ...(reads ? { reads } : { list: true }), maxEntries: workspaceLimits.directoryEntries, maxFile: workspaceLimits.fileBytes,
      linuxMount: request.linuxMount, directoriesOnly: request.directoriesOnly };
    let packet: Packet;
    if (run) {
      packet = await run(directoryPath, request.identity, input);
    } else if (process.platform === "linux") {
      packet = await accessDirectory(input, { fs: hostFs, flags: constants, pathJoin: join });
    } else {
      packet = await runDirectoryAuthorityTask({ directoryPath, directoryFd: handle.fd, input,
        task: accessDirectory, signal: request.signal });
    }
    await assertDirectory();
    return packet;
  } catch {
    request.signal.throwIfAborted();
    throw new Error("sandbox_workspace_directory_unavailable");
  } finally { await handle.close(); }
}

export function createPosixStageReader(signal: AbortSignal) {
  if (process.platform !== "darwin") return {packet: posixDirectoryPacket, close: async () => {}};
  const worker = createMacDirectoryWorker<Input, Packet>(accessDirectory, signal);
  return {
    packet: (request: DirectoryRequest, reads?: ReadInput[]) => posixDirectoryPacket(request, reads, worker.run),
    close: worker.close,
  };
}
