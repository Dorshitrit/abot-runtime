export type DirectoryWriteInput = Readonly<{
  relativePath: string;
  content: string;
  privateTemporary?: boolean;
  /** The local sandbox review also verifies extended metadata before publishing a replacement. */
  reviewMetadata?: "inspect" | "preserve";
  /** Host-issued binding for a sandbox review whose pinned directory must still be in this project. */
  reviewLocation?: Readonly<{sourceRoot: string; directory: string;
    rootIdentity: Readonly<{device: string; inode: string; birthtimeNs: string}>}>;

  expectedVersion:
    | Readonly<{ kind: "absent" }>
    | Readonly<{
        kind: "file";
        device: string;
        inode: string;
        size: number;
        mode: number;
        modifiedNs: string;
        changedNs: string;
        digest: string;
      }>;
}>;

/** Self-contained trusted task: serialized into an isolated Node process. */
export async function commitDirectoryWrite(
  input: DirectoryWriteInput,
): Promise<void> {
  const fs = require("node:fs/promises") as typeof import("node:fs/promises");
  const { constants } = require("node:fs") as typeof import("node:fs");
  const { createHash, randomUUID } =
    require("node:crypto") as typeof import("node:crypto");
  const expected = input.expectedVersion;

  function failWrite(code: string): never {
    throw Object.assign(new Error(code), { code });
  }
  function hasNodeCode(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && error.code === code;
  }
  function isSingleComponent(value: string): boolean {
    if (!value || value === "." || value === "..") return false;
    if (value.includes("/") || value.includes("\\")) return false;
    return !value.includes("\0");
  }
  const segments = input.relativePath.split("/");
  if (!segments.every(isSingleComponent)) failWrite("filesystem_path_changed");
  const targetName = segments.pop()!;
  if (Buffer.byteLength(input.content, "utf8") > 1_048_576) {
    failWrite("filesystem_file_too_large");
  }

  async function enterChildDirectory(name: string): Promise<void> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    const flags =
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    try {
      handle = await fs.open(name, flags);
    } catch (error) {
      if (!hasNodeCode(error, "ENOENT")) throw error;
      try {
        await fs.mkdir(name);
      } catch (creationError) {
        if (!hasNodeCode(creationError, "EEXIST")) throw creationError;
      }
      handle = await fs.open(name, flags);
    }
    try {
      const held = await handle.stat({ bigint: true });
      if (!held.isDirectory()) failWrite("filesystem_path_changed");
      process.chdir(name);
      const entered = await fs.stat(".", { bigint: true });
      if (held.dev !== entered.dev || held.ino !== entered.ino) {
        failWrite("filesystem_path_changed");
      }
    } finally {
      await handle.close();
    }
  }
  if (input.reviewMetadata && (segments.length || expected.kind !== "file")) failWrite("sandbox_review_metadata");
  for (const segment of segments) await enterChildDirectory(segment);

  function hasExpectedMetadata(info: import("node:fs").BigIntStats): boolean {
    if (expected.kind !== "file" || !info.isFile()) return false;
    if (String(info.dev) !== expected.device) return false;
    if (String(info.ino) !== expected.inode) return false;
    if (Number(info.size) !== expected.size) return false;
    if ((Number(info.mode) & 0o7777) !== expected.mode) return false;
    if (String(info.mtimeNs) !== expected.modifiedNs) return false;
    return String(info.ctimeNs) === expected.changedNs;
  }
  // Serialized with this task. Only fixed OS programs run, with an empty environment
  // apart from the locale. Their bounded outputs never enter logs or the tool result.
  async function protectedMetadata(name: string, handle: import("node:fs/promises").FileHandle, includeValue: boolean) {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    function observe(executable: string, args: string[]): string {
      return execFileSync(executable, args, {encoding: "utf8", env: {LC_ALL: "C"},
        stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8192, timeout: 2500, killSignal: "SIGKILL"});
    }
    try {
      const path = "./" + name;
      const stat = await handle.stat({bigint: true});
      const bound = async () => {
        const named = await fs.lstat(path, {bigint: true});
        return named.isFile() && named.nlink === 1n && stat.dev === named.dev && stat.ino === named.ino &&
          stat.birthtimeNs === named.birthtimeNs && stat.ctimeNs === named.ctimeNs;
      };
      if (!await bound() || Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o7000n) !== 0n)
        failWrite("sandbox_review_metadata");
      const parent = await fs.stat(".", {bigint: true});
      const darwin = process.platform === "darwin";
      const group = darwin || (parent.mode & 0o2000n) !== 0n ? Number(parent.gid) : process.getegid?.();
      if (Number(stat.gid) !== group) failWrite("sandbox_review_metadata");
      let attribute = "";
      if (darwin) {
        // -e prints ACL entries even when the permissions marker is @ for xattrs.
        const listing = observe("/bin/ls", ["-ldneO", path]).trimEnd().split("\n");
        const [permissions, , , , flags] = listing[0].trimStart().split(/\s+/u);
        if (listing.length !== 1 || !/^-[rwx-]{9}@?$/u.test(permissions) || flags !== "-") failWrite("sandbox_review_metadata");
        const names = observe("/usr/bin/xattr", ["-s", path]);
        if (names) {
          if (names !== "com.apple.provenance\n") failWrite("sandbox_review_metadata");
          attribute = "com.apple.provenance";
          if (includeValue) {
            const hex = observe("/usr/bin/xattr", ["-psx", "com.apple.provenance", path]).replace(/\s+/gu, "");
            if (!/^(?:[a-f0-9]{2})+$/iu.test(hex)) failWrite("sandbox_review_metadata");
            attribute += ":" + createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
          }
        }
      } else if (process.platform === "linux") {
        // Python's standard library can list names when the attr utilities are absent.
        try {
          if (observe("/usr/bin/getfattr", ["-h", "-m", "-", "--", path]).trim()) failWrite("sandbox_review_metadata");
        } catch (error) {
          if (!hasNodeCode(error, "ENOENT")) throw error;
          observe("/usr/bin/python3", ["-I", "-S", "-c",
            "import os,sys; sys.exit(bool(os.listxattr(sys.argv[1],follow_symlinks=False)))", path]);
        }
        const permissions = observe("/bin/ls", ["-ldn", path]).trimStart().split(/\s+/u)[0];
        const flags = observe("/usr/bin/lsattr", ["-d", path]).trimStart().split(/\s+/u)[0];
        if (!/^-[rwx-]{9}$/u.test(permissions) || !/^[-e]+$/u.test(flags)) failWrite("sandbox_review_metadata");
        attribute = flags;
      } else failWrite("sandbox_review_metadata");
      if (!await bound()) failWrite("sandbox_review_metadata");
      return [String(stat.uid), String(stat.gid), String(stat.mode), attribute].join("/");
    } catch { failWrite("sandbox_review_metadata"); }
  }
  async function assertExpectedTarget(temporary?: import("node:fs/promises").FileHandle, temporaryName?: string): Promise<void> {
    let target: Awaited<ReturnType<typeof fs.open>>;
    try {
      target = await fs.open(
        targetName,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (hasNodeCode(error, "ENOENT") && expected.kind === "absent") return;
      failWrite("filesystem_target_changed");
    }
    try {
      const before = await target.stat({ bigint: true });
      if (!hasExpectedMetadata(before)) failWrite("filesystem_target_changed");
      if (expected.kind !== "file") failWrite("filesystem_target_changed");
      if (input.reviewMetadata === "inspect") {
        await protectedMetadata(targetName, target, false);
        return;
      }
      const bytes = Buffer.alloc(expected.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await target.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (bytesRead <= 0) failWrite("filesystem_target_changed");
        offset += bytesRead;
      }
      const after = await target.stat({ bigint: true });
      if (!hasExpectedMetadata(after)) failWrite("filesystem_target_changed");
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== expected.digest) failWrite("filesystem_target_changed");
      if (input.reviewMetadata === "preserve") {
        if (!temporary || !temporaryName) failWrite("sandbox_review_metadata");
        const original = await protectedMetadata(targetName, target, true);
        if (await protectedMetadata(temporaryName, temporary, true) !== original) failWrite("sandbox_review_metadata");
        if (!hasExpectedMetadata(await fs.lstat(targetName, {bigint: true}))) failWrite("filesystem_target_changed");
      }
    } finally {
      await target.close();
    }
  }

  function verifyReviewLocation(): void {
    const location = input.reviewLocation;
    if (!location) return;
    const sync = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const relative = path.relative(location.sourceRoot, location.directory);
    if (!path.isAbsolute(location.sourceRoot) || !path.isAbsolute(location.directory) || path.isAbsolute(relative) ||
        relative === ".." || relative.startsWith(".." + path.sep)) failWrite("filesystem_path_changed");
    const root = sync.lstatSync(location.sourceRoot, {bigint: true});
    if (!root.isDirectory() || String(root.dev) !== location.rootIdentity.device ||
        String(root.ino) !== location.rootIdentity.inode || String(root.birthtimeNs) !== location.rootIdentity.birthtimeNs ||
        sync.realpathSync.native(location.sourceRoot) !== location.sourceRoot ||
        sync.realpathSync.native(location.directory) !== location.directory ||
        sync.realpathSync.native(".") !== location.directory) failWrite("filesystem_path_changed");
  }

  verifyReviewLocation();
  if (input.reviewMetadata === "inspect") return assertExpectedTarget();
  const parent = await fs.open(
    ".",
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const temporaryName = `.abot-${targetName}-${randomUUID()}.tmp`;
  let temporaryCreated = false;
  try {
    const temporary = await fs.open(temporaryName, "wx", input.privateTemporary ? 0o600 : undefined);
    temporaryCreated = true;
    try {
      await temporary.writeFile(input.content, "utf8");
      if (expected.kind === "file") await temporary.chmod(expected.mode);
      await temporary.sync();
      await assertExpectedTarget(temporary, temporaryName);
      verifyReviewLocation();
      if (expected.kind === "file") {
        if (input.reviewLocation) {
          const sync = require("node:fs") as typeof import("node:fs");
          if (!hasExpectedMetadata(sync.lstatSync(targetName, {bigint: true}))) failWrite("filesystem_target_changed");
          sync.renameSync(temporaryName, targetName);
        } else await fs.rename(temporaryName, targetName);
        temporaryCreated = false;
      } else {
        try {
          if (input.reviewLocation) (require("node:fs") as typeof import("node:fs")).linkSync(temporaryName, targetName);
          else await fs.link(temporaryName, targetName);
        } catch (error) {
          if (hasNodeCode(error, "EEXIST")) failWrite("filesystem_target_changed");
          throw error;
        }
        const removed = await fs.rm(temporaryName, {force: true}).then(() => true).catch(() => false);
        temporaryCreated = !removed;
      }
    } finally {
      await temporary.close();
    }
    await parent.sync().catch(() => undefined);
  } finally {
    if (temporaryCreated)
      await fs.rm(temporaryName, { force: true }).catch(() => undefined);
    await parent.close().catch(() => undefined);
  }
}
