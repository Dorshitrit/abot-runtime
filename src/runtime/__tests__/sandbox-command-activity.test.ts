import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { assertSandboxCommandsIdle, registerSandboxCommand } from "../command-sandbox/host/command-activity.js";
import { withSandboxSetupLock } from "../command-sandbox/host/setup-lock.js";

test("a machine update waits for all commands, and commands cannot enter during the update", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-command-activity-")));
  const checkIdle = () => withSandboxSetupLock(root, () => assertSandboxCommandsIdle(root));
  try {
    const [releaseFirst, releaseSecond] = await Promise.all([registerSandboxCommand(root), registerSandboxCommand(root)]);
    await expect(checkIdle()).rejects.toThrow("sandbox_commands_active");
    await releaseFirst();
    await expect(checkIdle()).rejects.toThrow("sandbox_commands_active");
    await releaseSecond();
    await withSandboxSetupLock(root, async () => {
      await assertSandboxCommandsIdle(root);
      await expect(registerSandboxCommand(root)).rejects.toThrow("sandbox_setup_busy");
    });
    await (await registerSandboxCommand(root))();
    await checkIdle();
  } finally { await rm(root, {force: true, recursive: true}); }
});
