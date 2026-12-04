import { spawn } from "node:child_process";
import { posix, win32 } from "node:path";
import { ConversationFileError } from "./conversation-file-format.js";

export function conversationRevealLabel(platform: NodeJS.Platform = process.platform) {
  if (platform === "darwin") return "Show in Finder";
  if (platform === "win32") return "Show in File Explorer";
  if (platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) return "Open containing folder";
}

function revealFailure() {
  return new ConversationFileError("folder_reveal_failed", 502, "The file manager could not show this file.");
}

/** Called with a verified host path. File managers receive argv directly and never execute the file. */
export function revealConversationFile(absolutePath: string): Promise<void> {
  const platform = process.platform;
  if (!conversationRevealLabel(platform) || !(platform === "win32" ? win32 : posix).isAbsolute(absolutePath)) return Promise.reject(revealFailure());
  let executable: string, args: string[];
  if (platform === "win32") {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !/^[a-z]:\\windows$/i.test(systemRoot) || !/^[a-z]:\\/i.test(absolutePath) || /["\p{Cc}]/u.test(absolutePath))
      return Promise.reject(revealFailure());
    executable = win32.join(systemRoot, "explorer.exe");
    // Explorer parses a command line with the quoted path immediately after the comma.
    args = ['/select,"' + absolutePath + '"'];
  } else if (platform === "darwin") {
    executable = "/usr/bin/open";
    args = ["-R", absolutePath];
  } else {
    executable = "/usr/bin/xdg-open";
    args = [posix.dirname(absolutePath)];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {shell: false, stdio: "ignore", windowsHide: true,
      ...(platform === "win32" ? {windowsVerbatimArguments:true} : {})});
    child.once("error", () => reject(revealFailure()));
    if (platform === "darwin") {
      // open reports whether Launch Services accepted the reveal request.
      const timeout = setTimeout(() => { child.kill(); reject(revealFailure()); }, 5000);
      child.once("close", code => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else reject(revealFailure());
      });
    } else {
      // Explorer and xdg-open can outlive the request for the lifetime of the folder window.
      child.once("spawn", () => { child.unref(); resolve(); });
    }
  });
}
