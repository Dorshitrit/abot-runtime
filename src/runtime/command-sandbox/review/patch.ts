import { createHash } from "node:crypto";
import type { ReviewedFile } from "./contracts.js";

function quotePath(path: string): string {
  const escaped = Array.from(Buffer.from(path), byte => {
    if (byte === 34 || byte === 92) return "\\" + String.fromCharCode(byte);
    if (byte < 32 || byte > 126) return "\\" + byte.toString(8).padStart(3, "0");
    return String.fromCharCode(byte);
  }).join("");
  return /[\\\s"]/u.test(escaped) ? '"' + escaped + '"' : escaped;
}

function blobId(content: string | null): string {
  return content === null ? "0".repeat(40) :
    createHash("sha1").update("blob " + Buffer.byteLength(content) + "\0").update(content).digest("hex");
}

function side(content: string | null, prefix: string) {
  if (!content) return {count: 0, text: ""};
  const terminated = content.endsWith("\n");
  let count = terminated ? 0 : 1;
  for (let i = 0; i < content.length; ++i) if (content.charCodeAt(i) === 10) ++count;
  const body = terminated ? content.slice(0, -1) : content;
  const text = prefix + body.replaceAll("\n", "\n" + prefix) + "\n";
  return {count, text: text + (terminated ? "" : "\\ No newline at end of file\n")};
}

export function renderSandboxPatch(files: readonly ReviewedFile[]): string {
  return files.map(file => {
    const a = quotePath("a/" + file.path), b = quotePath("b/" + file.path);
    const oldMode = file.original && file.original.mode & 0o111 ? "100755" : "100644";
    const newMode = file.executable ? "100755" : "100644";
    const header = ["diff --git " + a + " " + b];
    if (file.before === null) header.push("new file mode " + newMode);
    else if (file.after === null) header.push("deleted file mode " + oldMode);
    else if (oldMode !== newMode) header.push("old mode " + oldMode, "new mode " + newMode);
    if (file.before === file.after) return header.join("\n") + "\n";
    const unchangedMode = file.before !== null && file.after !== null && oldMode === newMode;
    header.push("index " + blobId(file.before) + ".." + blobId(file.after) + (unchangedMode ? " " + oldMode : ""));
    const before = side(file.before, "-"), after = side(file.after, "+");
    if (!before.count && !after.count) return header.join("\n") + "\n";
    header.push("--- " + (file.before === null ? "/dev/null" : a), "+++ " + (file.after === null ? "/dev/null" : b));
    header.push("@@ -" + (before.count ? 1 : 0) + "," + before.count + " +" + (after.count ? 1 : 0) + "," + after.count + " @@");
    return header.join("\n") + "\n" + before.text + after.text;
  }).join("");
}
