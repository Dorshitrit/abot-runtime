import { mkdir, mkdtemp, readdir, rename, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ensurePrivateRuntimeDirectory } from "../local-host/private-directory.js";
import { verifyWindowsPrivateAccess } from "../local-host/windows-private-access.js";
import { persistenceFailure } from "./support/windows-persistence.js";

vi.mock("../local-host/windows-private-access.js", () => ({ verifyWindowsPrivateAccess: vi.fn() }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename), rmdir: vi.fn(actual.rmdir) };
});

let root: string;
let directory: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "private-directory-"));
  directory = join(root, "state");
  vi.stubGlobal("process", { ...process, platform: "win32" });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function expectPrivateFailure(reason: string) {
  const result = ensurePrivateRuntimeDirectory(directory);
  await expect(result).rejects.toMatchObject({ message: "local_runtime_directory_not_private", cause: reason });
  await expect(result).rejects.not.toHaveProperty("code");
  expect(await result.catch(error => JSON.stringify(error))).toBe("{}");
  const reported = await result.catch(persistenceFailure);
  expect(reported).toMatchObject({ message: `local_runtime_directory_not_private (${reason})` });
  expect(String(reported)).not.toContain(directory);
}

test("the persistence report never appends an unrecognized cause", () => {
  const error = new Error("local_runtime_directory_not_private", { cause: directory });
  expect(persistenceFailure(error)).toBe(error);
  expect(String(persistenceFailure(error))).not.toContain(directory);
});

test.each([
  [{ killed: true, code: null, signal: "SIGTERM" }, "windows_access_timeout"],
  [{ killed: true, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", signal: "SIGTERM" }, "windows_verifier_failed"],
  [{ cause: "windows_access_timeout" }, "windows_access_timeout"],
  [{ code: 1 }, "windows_verifier_failed"],
  [{ code: 2 }, "windows_reparse_point"],
  [{ code: 4 }, "windows_acl_denied"],
] as const)("a rejected verifier never publishes the directory (%o)", async (failure, reason) => {
  const error = Object.assign(new Error("sensitive helper command"), failure, { stderr: directory });
  vi.mocked(verifyWindowsPrivateAccess).mockRejectedValueOnce(error);
  await expectPrivateFailure(reason);
  expect(rename).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual([]);
});

test("a failed rename is distinct from an ACL rejection", async () => {
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error(directory), { code: "EACCES" }));
  await expectPrivateFailure("windows_directory_rename_failed");
  expect(await readdir(root)).toEqual([]);
});

test("a concurrent installation must pass its own ACL check", async () => {
  vi.mocked(rename).mockImplementationOnce(async () => {
    await mkdir(directory);
    throw new Error("another writer published first");
  });
  vi.mocked(verifyWindowsPrivateAccess).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Object.assign(new Error(directory), { code: 3 }));
  await expectPrivateFailure("windows_acl_denied");
  expect(verifyWindowsPrivateAccess).toHaveBeenLastCalledWith(directory, false);
  expect(await readdir(root)).toEqual(["state"]);
});

test("a cleanup error cannot replace the original verifier failure or leak the path", async () => {
  vi.mocked(verifyWindowsPrivateAccess).mockRejectedValueOnce(Object.assign(new Error(directory), { code: 4 }));
  vi.mocked(rmdir).mockRejectedValueOnce(new Error(directory));
  await expectPrivateFailure("windows_acl_denied");
  expect(rmdir).toHaveBeenCalledOnce();
});

test("a cleanup error on its own still fails closed", async () => {
  vi.mocked(rmdir).mockRejectedValueOnce(new Error(directory));
  await expectPrivateFailure("windows_directory_cleanup_failed");
});
