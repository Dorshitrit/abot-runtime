import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  createHostCompanionState,
  runHostCompanionCli,
} from "../../cli/host-companion.js";
import { assertPrivateRuntimeAccess } from "../local-host/private-access.js";

const temporaryHome = vi.hoisted(() => ({ directory: "" }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => temporaryHome.directory,
}));
vi.mock("../local-host/private-access.js", async (original) => {
  const access =
    await original<typeof import("../local-host/private-access.js")>();
  return {
    ...access,
    assertPrivateRuntimeAccess: vi.fn(access.assertPrivateRuntimeAccess),
  };
});

beforeEach(async () => {
  temporaryHome.directory = await mkdtemp(
    join(tmpdir(), "abot-companion-status-"),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(assertPrivateRuntimeAccess).mockReset();
  await rm(temporaryHome.directory, { recursive: true, force: true });
});

async function fixture() {
  const state = createHostCompanionState();
  const saved = {
    version: 1 as const,
    url: "ws://127.0.0.1:5184",
    hostId: randomUUID(),
    credential: "a".repeat(43),
  };
  await state.write(saved);
  return { state, saved, file: join(state.directory, "connection.json") };
}

async function duringNextConnectionCheck(
  file: string,
  action: () => Promise<void>,
) {
  const { assertPrivateRuntimeAccess: actual } = await vi.importActual<
    typeof import("../local-host/private-access.js")
  >("../local-host/private-access.js");
  let pending = true;
  vi.mocked(assertPrivateRuntimeAccess).mockImplementation(
    async (path, ...args) => {
      await actual(path, ...args);
      if (path !== file || !pending) return;
      pending = false;
      await action();
    },
  );
}

test.each(["before reading", "during access verification"])(
  "status reports unpaired when revoked %s",
  async (phase) => {
    const { state, saved, file } = await fixture();
    await duringNextConnectionCheck(file, async () => {
      await state.remove(saved);
      if (phase === "during access verification")
        throw new Error("host_companion_state_not_private");
    });
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    await runHostCompanionCli(["status"]);
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(output.mock.calls[0][0])).toEqual({
      paired: false,
      connected: false,
    });
  },
);

test("status propagates the original access error for an existing connection", async () => {
  const { file } = await fixture();
  const accessError = new Error("host_companion_state_not_private");
  await duringNextConnectionCheck(file, async () => {
    throw accessError;
  });
  await expect(runHostCompanionCli(["status"])).rejects.toBe(accessError);
});

test("status rejects malformed saved data", async () => {
  const { file } = await fixture();
  await writeFile(file, "{invalid JSON");
  await expect(runHostCompanionCli(["status"])).rejects.toBeInstanceOf(
    SyntaxError,
  );
});
