import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { commitDirectoryWrite, type DirectoryWriteInput } from "./commit-file.js";

test.skipIf(process.platform === "win32")("keeps the original when the replacement metadata cannot be verified", async () => {
  const root = await mkdtemp(join(tmpdir(), "abot-unmatched-metadata-"));
  const path = join(root, "file.txt");
  try {
    await writeFile(path, "old", {mode: 0o600});
    const stat = await lstat(path, {bigint: true});
    const input: DirectoryWriteInput = {relativePath: "file.txt", content: "new", privateTemporary: true, reviewMetadata: "preserve",
      expectedVersion: {kind: "file", device: String(stat.dev), inode: String(stat.ino), size: Number(stat.size),
        mode: Number(stat.mode & 0o777n), modifiedNs: String(stat.mtimeNs), changedNs: String(stat.ctimeNs),
        digest: createHash("sha256").update("old").digest("hex")}};
    // Keep privileged attributes untouched. In the isolated writer process, supply
    // two different synthetic provenance values, or simulate missing Linux observers.
    const program = `
      const __name=(target,name)=>Object.defineProperty(target,"name",{value:name,configurable:true});
      const cp=require("node:child_process");
      let observations=0;
      cp.execFileSync=(file,args)=>{
        if (process.platform==="linux") {
          if (file==="/usr/bin/getfattr" || file==="/usr/bin/python3") {++observations; throw Object.assign(new Error("missing"),{code:"ENOENT"}); }
        } else if (process.platform==="darwin") {
          if (file==="/bin/ls") return "-rw-------@ 1 owner group - 3 file\\n";
          if (file==="/usr/bin/xattr" && args[0]==="-s") return "com.apple.provenance\\n";
          if (file==="/usr/bin/xattr" && args[0]==="-psx") {++observations; return args[2]==="./file.txt" ? "01\\n" : "02\\n";}
        }
        throw Error("Unexpected metadata command");
      };
      const task=(${commitDirectoryWrite.toString()});
      task(JSON.parse(process.argv[1])).then(()=>{process.exitCode=1},error=>{process.stdout.write(error.code+":"+observations)});
    `;
    const {stdout} = await promisify(execFile)(process.execPath, ["--input-type=commonjs", "-e", program, JSON.stringify(input)],
      {cwd: root, env: {LC_ALL: "C"}, maxBuffer: 256, timeout: 10_000});
    expect(stdout).toBe("sandbox_review_metadata:2");
    expect(await readFile(path, "utf8")).toBe("old");
    expect(await readdir(root)).toEqual(["file.txt"]);
  } finally { await rm(root, {recursive: true, force: true}); }
});
