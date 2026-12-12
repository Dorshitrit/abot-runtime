// Both programs receive the verified source and destination directory descriptors as 3 and 4.
// They wait for one byte so the host can revalidate both names after interpreter startup.
import { spawn } from "node:child_process";
import { nativeExpectedDocumentId } from "./mac-document-tracking.js";
import { macDocumentRenameGuard } from "./mac-document-rename.js";

const macRename = (guardDocument: boolean) => `
ObjC.bindFunction("write", ["int", ["int", "char *", "int"]]);
ObjC.bindFunction("read", ["int", ["int", "void *", "int"]]);
ObjC.bindFunction("renameatx_np", ["int", ["int", "char *", "int", "char *", "uint32"]]);
${guardDocument ? macDocumentRenameGuard : ""}
function run(args) {
  ${guardDocument ? `const incoming = documentVersion(3, args[0]), destination = documentVersion(4, args[1]);
  if (incoming === null || destination === null) throw Error("unverified");` : ""}
  const buffer = $.NSMutableData.dataWithLength(1);
  if ($.write(1, "R", 1) !== 1 || $.read(0, buffer.mutableBytes, 1) !== 1) throw Error("cancelled");
  ${guardDocument ? `try {
    if (!sameVersion(incoming, 3, args[0]) || !sameVersion(destination, 4, args[1]) ||
        !namedTrackingMatches(3, args[0], "") || !namedTrackingMatches(4, args[1], args[3])) {
      $.write(1, "N", 1); return;
    }
  } catch (error) {
    $.write(1, "N", 1); return;
  }` : ""}
  const flags = args[2] === "new" ? 4 : 0; // RENAME_EXCL
  $.write(1, $.renameatx_np(3, args[0], 4, args[1], flags) === 0 ? "Y" : "N", 1);
}`;

const linuxRename = `
import ctypes, errno, os, sys
def take(name, directory):
    # One rename takes whatever the name holds now to a private name, where it can be identified.
    held = ".abot-rename-" + os.urandom(16).hex() + ".tmp"
    os.rename(name, held, src_dir_fd=directory, dst_dir_fd=directory)
    return held
def settle(held, name, directory):
    # Remove the linked file's extra name. Another process's file gets its name back, without a receipt.
    found = os.stat(held, dir_fd=directory, follow_symlinks=False)
    if (found.st_dev, found.st_ino) != (linked.st_dev, linked.st_ino):
        os.link(held, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        os.unlink(held, dir_fd=directory)
        sys.exit(1)
    os.unlink(held, dir_fd=directory)
rename = ctypes.CDLL(None, use_errno=True).renameat2
rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
flags = 1 if sys.argv[3] == "new" else 0  # RENAME_NOREPLACE
os.write(1, b"R")
if not os.read(0, 1):
    sys.exit(1)
status = rename(3, os.fsencode(sys.argv[1]), 4, os.fsencode(sys.argv[2]), flags)
if status != 0 and flags and ctypes.get_errno() == errno.EINVAL:
    # A Windows drive mounted in WSL has no exclusive rename. A hard link refuses an existing
    # name in the same way and keeps the file itself.
    try:
        os.link(sys.argv[1], sys.argv[2], src_dir_fd=3, dst_dir_fd=4, follow_symlinks=False)
    except OSError:
        os.write(1, b"N")
        sys.exit(0)
    linked = os.stat(sys.argv[2], dir_fd=4, follow_symlinks=False)
    # The old name may have been replaced since the link, so it is removed only while it is still the linked file.
    try:
        held = take(sys.argv[1], 3)
    except OSError:
        # The old name did not move. Withdraw the new one so that the file keeps a single name.
        settle(take(sys.argv[2], 4), sys.argv[2], 4)
        os.write(1, b"N")
        sys.exit(0)
    settle(held, sys.argv[1], 3)
    status = 0
os.write(1, b"Y" if status == 0 else b"N")`;

export function renamePosixReviewedFile(sourceFd: number, destinationFd: number, source: string,
  destination: string, exclusive: boolean, confirm: () => Promise<void>, signal?: AbortSignal, mode?: "guard-document", expectedDocumentId: number | null = null): Promise<boolean> {
  const darwin = process.platform === "darwin";
  if (!darwin && process.platform !== "linux") throw new Error("sandbox_review_rename_unsupported");
  const helperArgs = darwin ? ["-l", "JavaScript", "-e", macRename(mode === "guard-document"), "--"] : ["-I", "-S", "-c", linuxRename];
  helperArgs.push(source, destination, exclusive ? "new" : "replace");
  if (mode === "guard-document") helperArgs.push(nativeExpectedDocumentId(expectedDocumentId));
  const lifetime = signal ? AbortSignal.any([AbortSignal.timeout(30_000), signal]) : AbortSignal.timeout(30_000);
  lifetime.throwIfAborted();
  const child = spawn(darwin ? "/usr/bin/osascript" : "/usr/bin/python3", helperArgs, {
    cwd: "/", stdio: ["pipe", "pipe", "ignore", sourceFd, destinationFd], env: { LC_ALL: "C" }, signal: lifetime,
  });
  return new Promise((resolve, reject) => {
    let confirmed = false;
    let receipt: string | undefined;
    let processError: Error | undefined;
    let verification: Promise<void> | undefined;
    child.stdin!.on("error", () => undefined);
    child.once("error", error => { processError = error; });
    child.stdout!.on("data", (ready: Buffer) => {
      if (verification) {
        if (confirmed) receipt = (receipt ?? "") + ready.toString();
        return;
      }
      verification = (async () => {
        if (!ready.equals(Buffer.from("R"))) throw new Error("sandbox_review_rename_unsupported");
        await confirm();
        if (lifetime.aborted) { child.stdin!.end(); return; }
        confirmed = true;
        child.stdin!.end("G");
      })().catch(error => { child.stdin!.end(); throw error; });
      // A failure is returned after the helper has exited.
      void verification.catch(() => {});
    });
    child.once("close", (code) => {
      void Promise.resolve(verification).then(() => {
        if (!confirmed || receipt === "N") return false;
        if (code !== 0 || processError || receipt !== "Y") throw processError ?? new Error("sandbox_review_rename_result_unknown");
        return true;
      }).then(resolve, reject);
    });
  });
}
