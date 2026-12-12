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
          if (file==="/usr/bin/stat") return (process.argv[2] ?? "0")+"\\n";
          if (file==="/bin/ls") return "-rw-------@ 1 owner group "+(process.argv[4] ?? "-")+" 3 file\\n";
          if (file==="/usr/bin/xattr" && args[0]==="-s") return process.argv[3] ?? "com.apple.provenance\\n";
          if (file==="/usr/bin/xattr" && args[0]==="-psx") {++observations; return args[2]==="./file.txt" ? "01\\n" : "02\\n";}
        }
        throw Error("Unexpected metadata command");
      };
      const task=(${commitDirectoryWrite.toString()});
      task(JSON.parse(process.argv[1])).then(()=>process.stdout.write("ordinary:"+observations),error=>process.stdout.write(error.code+":"+observations));
    `;
    const {stdout} = await promisify(execFile)(process.execPath, ["--input-type=commonjs", "-e", program, JSON.stringify(input)],
      {cwd: root, env: {LC_ALL: "C"}, maxBuffer: 256, timeout: 10_000});
    expect(stdout).toBe("sandbox_review_metadata:2");
    if (process.platform === "darwin") {
      const inspect = async (flags: string, names: string, symbolic = "-", edit = true) => {
        const request = {...input, reviewMetadata: "inspect", inspectMacDocument: edit};
        const result = await promisify(execFile)(process.execPath,
          ["--input-type=commonjs", "-e", program, JSON.stringify(request), flags, names, symbolic],
          {cwd: root, env: {LC_ALL: "C"}, maxBuffer: 256, timeout: 10_000});
        return result.stdout;
      };
      // UF_TRACKED can be hidden in the textual flags column. The raw numeric flags decide the route.
      expect(await inspect("64", "")).toBe("sandbox_review_mac_document:0");
      expect(await inspect("64", "com.apple.provenance\n")).toBe("sandbox_review_mac_document:0");
      expect(await inspect("64", "com.apple.TextEncoding\n", "tracked")).toBe("sandbox_review_mac_document:0");
      expect(await inspect("64", "com.apple.FinderInfo\n")).toBe("sandbox_review_metadata_protected:0");
      expect(await inspect("65", "")).toBe("sandbox_review_metadata_protected:0");
      expect(await inspect("64", "", "-", false)).toBe("sandbox_review_metadata_protected:0");
      expect(await inspect("0", "", "tracked")).toBe("sandbox_review_metadata:0");
      expect(await inspect("0", "")).toBe("ordinary:0");
      expect(await inspect("0", "com.apple.provenance\n")).toBe("ordinary:0");
    }
    expect(await readFile(path, "utf8")).toBe("old");
    expect(await readdir(root)).toEqual(["file.txt"]);
  } finally { await rm(root, {recursive: true, force: true}); }
});

// A Windows drive mounted in WSL answers the inode-flags request with "Operation not supported".
test.runIf(process.platform === "linux").each([
  ["a filesystem without inode flags", "Operation not supported While reading flags on", "saved", "new"],
  ["a terminal that is not a filesystem object", "Inappropriate ioctl for device While reading flags on", "saved", "new"],
  ["flags that could not be read", "Permission denied While reading flags on", "sandbox_review_metadata", "old"],
])("rewrites a reviewed file in place on %s only when the flags request itself is unsupported", async (_case, refusal, outcome, content) => {
  const root = await mkdtemp(join(tmpdir(), "abot-flagless-metadata-"));
  const path = join(root, "file.txt");
  try {
    await writeFile(path, "old", {mode: 0o600});
    const stat = await lstat(path, {bigint: true});
    const input: DirectoryWriteInput = {relativePath: "file.txt", content: "new", privateTemporary: true, reviewMetadata: "preserve",
      expectedVersion: {kind: "file", device: String(stat.dev), inode: String(stat.ino), size: Number(stat.size),
        mode: Number(stat.mode & 0o777n), modifiedNs: String(stat.mtimeNs), changedNs: String(stat.ctimeNs),
        digest: createHash("sha256").update("old").digest("hex")}};
    // Every other observer runs for real; only the flags request is answered the way the mounted drive answers it.
    const program = `
      const __name=(target,name)=>Object.defineProperty(target,"name",{value:name,configurable:true});
      const cp=require("node:child_process");
      const run=cp.execFileSync;
      cp.execFileSync=(file,args,options)=>{
        if (file!=="/usr/bin/lsattr") return run(file,args,options);
        throw Object.assign(new Error("Command failed"),{status:1,stderr:"/usr/bin/lsattr: "+process.argv[2]+" "+args[1]+"\\n"});
      };
      const task=(${commitDirectoryWrite.toString()});
      task(JSON.parse(process.argv[1])).then(()=>{process.stdout.write("saved")},error=>{process.stdout.write(String(error.code))});
    `;
    const {stdout} = await promisify(execFile)(process.execPath, ["--input-type=commonjs", "-e", program, JSON.stringify(input), refusal],
      {cwd: root, env: {LC_ALL: "C"}, maxBuffer: 256, timeout: 10_000});
    expect(stdout).toBe(outcome);
    expect(await readFile(path, "utf8")).toBe(content);
    // The same file object keeps the permissions and streams that only the mounted drive's own system can see.
    expect((await lstat(path, {bigint: true})).ino).toBe(stat.ino);
    expect(await readdir(root)).toEqual(["file.txt"]);
  } finally { await rm(root, {recursive: true, force: true}); }
});
