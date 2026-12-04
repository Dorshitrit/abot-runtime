import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertHostDirectory, exists, replacePrivateFile } from "./ownership.js";

type StageKind = "wsl-image" | "lima-release";

/** Only called while the caller holds the cross-process setup lock. The receipt is
 * installed before creating the directory. Its path cannot designate a project or distro. */
export async function recoverSetupStage(home: string, kind: StageKind, identity: string): Promise<void> {
  const receipt = join(home, kind + "-staging.json");
  if (!await exists(receipt)) return;
  const record = JSON.parse(await readFile(receipt, "utf8")) as { token: string; identity: string };
  if (record.identity !== identity || !/^[a-f0-9]{32}$/.test(record.token)) throw new Error("host_storage_untrusted");
  const stage = join(home, "." + kind + "-" + record.token);
  if (await exists(stage)) {
    await assertHostDirectory(stage);
    await rm(stage, { recursive: true });
  }
  await rm(receipt);
}

export async function withSetupStage<T>(home: string, kind: StageKind, identity: string, operation: (directory: string) => Promise<T>): Promise<T> {
  await recoverSetupStage(home, kind, identity);
  const token = randomBytes(16).toString("hex");
  const stage = join(home, "." + kind + "-" + token);
  if (await exists(stage)) throw new Error("host_storage_untrusted");
  await replacePrivateFile(join(home, kind + "-staging.json"), JSON.stringify({ token, identity }));
  try {
    await assertHostDirectory(stage, true);
    return await operation(stage);
  } finally { await recoverSetupStage(home, kind, identity); }
}
