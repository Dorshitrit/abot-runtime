import * as fs from "node:fs/promises";
import { join } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import { openLockOwnerFile } from "../../../plugins/memory/source/lock-owner-file.js";
import { acquireStoreLock } from "../../../plugins/memory/source/store-lock.js";
import { createPortablePluginFixture, removePortablePluginFixtures } from "./windows-portable-plugins-fixture.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

afterEach(async () => {
  vi.mocked(fs.open).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await removePortablePluginFixtures();
});

test("opens a regular owner record and rejects a directory junction", async () => {
  const context = await createPortablePluginFixture("memory");
  const ownerPath = join(context.stateDir, "owner.json");
  await fs.writeFile(ownerPath, "owner");
  const handle = await openLockOwnerFile(ownerPath);
  try {
    expect(await handle.readFile("utf8")).toBe("owner");
  } finally {
    await handle.close();
  }
  const junction = join(context.stateDir, "owner-junction");
  await fs.symlink(context.stateDir, junction, "junction");
  await expect(openLockOwnerFile(junction)).rejects.toMatchObject({ code: "ELOOP" });
});

test("rejects an owner-file symlink when the host permits creating one", async ({ skip }) => {
  const context = await createPortablePluginFixture("memory");
  const target = join(context.stateDir, "target.json");
  const link = join(context.stateDir, "owner-link.json");
  await fs.writeFile(target, "owner");
  try {
    await fs.symlink(target, link, "file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      skip("Windows file symlink privilege is unavailable; junction rejection is tested separately.");
      return;
    }
    throw error;
  }
  await expect(openLockOwnerFile(link)).rejects.toMatchObject({ code: "ELOOP" });
  expect(await fs.readFile(target, "utf8")).toBe("owner");
});

test("rejects an owner replaced between the named check and open", async () => {
  const context = await createPortablePluginFixture("memory");
  const ownerPath = join(context.stateDir, "owner.json");
  await fs.writeFile(ownerPath, "original");
  const { open: nativeOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.open).mockImplementationOnce(async (path, flags, mode) => {
    await fs.rename(ownerPath, `${ownerPath}.old`);
    await fs.writeFile(ownerPath, "replacement");
    return nativeOpen(path, flags, mode);
  });
  await expect(openLockOwnerFile(ownerPath)).rejects.toMatchObject({ code: "EAGAIN" });
});

function emulateWindowsOwnerOpen(): void {
  const nativeProcess = Object.create(process) as NodeJS.Process;
  Object.defineProperty(nativeProcess, "platform", { value: "win32" });
  vi.stubGlobal("process", nativeProcess);
}

async function interceptOwnerOpen(ownerPath: string, beforeOpen: () => void | Promise<void>): Promise<void> {
  const actual = await vi.importActual<typeof fs>("node:fs/promises");
  vi.mocked(fs.open).mockImplementation(async (path, flags, mode) => {
    if (String(path) === ownerPath) await beforeOpen();
    return actual.open(path, flags, mode);
  });
}

async function holdMemoryLease() {
  const context = await createPortablePluginFixture("memory");
  const storePath = join(context.stateDir, "memory.json");
  const release = await acquireStoreLock(storePath);
  const leasePath = join(`${storePath}.lock`, "lease");
  const [ownerName] = await fs.readdir(leasePath);
  if (!ownerName) throw new Error("Fixture lock has no owner");
  return { storePath, leasePath, ownerName, ownerPath: join(leasePath, ownerName), release };
}

test("classifies a Windows owner-open denial as absent only after observing its deletion", async () => {
  const context = await createPortablePluginFixture("memory");
  const ownerPath = join(context.stateDir, "owner.json");
  await fs.writeFile(ownerPath, "original");
  emulateWindowsOwnerOpen();
  vi.mocked(fs.open).mockImplementationOnce(async () => {
    await fs.unlink(ownerPath);
    throw Object.assign(new Error("Windows pending deletion"), { code: "EPERM" });
  });
  await expect(openLockOwnerFile(ownerPath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("preserves a Windows permission denial while the observed owner still exists", async () => {
  const context = await createPortablePluginFixture("memory");
  const ownerPath = join(context.stateDir, "owner.json");
  await fs.writeFile(ownerPath, "original");
  emulateWindowsOwnerOpen();
  const denied = Object.assign(new Error("Permission denied"), { code: "EPERM", syscall: "open" });
  await interceptOwnerOpen(ownerPath, () => { throw denied; });
  await expect(openLockOwnerFile(ownerPath)).rejects.toBe(denied);
  expect(fs.open).toHaveBeenCalledTimes(2);
  expect(await fs.readFile(ownerPath, "utf8")).toBe("original");
});

test("a contender acquires its own lease after a transient Windows owner-open denial and release", async () => {
  emulateWindowsOwnerOpen();
  const holder = await holdMemoryLease();
  let ownerOpens = 0;
  await interceptOwnerOpen(holder.ownerPath, () => {
    ownerOpens += 1;
    if (ownerOpens === 1) {
      throw Object.assign(new Error("Temporary owner-open denial"), { code: "EPERM", syscall: "open" });
    }
  });

  let notifyLiveOwner!: () => void;
  const observedLiveOwner = new Promise<void>((resolve) => { notifyLiveOwner = resolve; });
  const contender = acquireStoreLock(holder.storePath, {
    waitMs: 2_000,
    retryMs: 1,
    processIsAlive(pid) {
      expect(pid).toBe(process.pid);
      notifyLiveOwner();
      return true;
    },
  });
  try {
    await Promise.race([observedLiveOwner, contender.then(() => {
      throw new Error("Contender acquired the live owner's lease before release");
    })]);
    expect(ownerOpens).toBeGreaterThanOrEqual(2);
    expect(await fs.readdir(holder.leasePath)).toEqual([holder.ownerName]);
    await holder.release();
    await contender;
    const contenderOwners = await fs.readdir(holder.leasePath);
    expect(contenderOwners).toHaveLength(1);
    expect(contenderOwners).not.toContain(holder.ownerName);
  } finally {
    await holder.release();
    await contender.then((release) => release(), () => undefined);
  }
});

test("persistent Windows owner-open denial leaves the live lease intact and the store unavailable", async () => {
  emulateWindowsOwnerOpen();
  const holder = await holdMemoryLease();
  const ownerRecord = await fs.readFile(holder.ownerPath, "utf8");
  const denied = Object.assign(new Error("Persistent owner-open denial"), { code: "EPERM", syscall: "open" });
  await interceptOwnerOpen(holder.ownerPath, () => { throw denied; });
  try {
    await expect(acquireStoreLock(holder.storePath, { waitMs: 2_000, retryMs: 1 }))
      .rejects.toMatchObject({ code: "memory_store_unavailable" });
    expect(await fs.readdir(holder.leasePath)).toEqual([holder.ownerName]);
    expect(await fs.readFile(holder.ownerPath, "utf8")).toBe(ownerRecord);
  } finally {
    await holder.release();
  }
});

test("does not accept a replacement owner after a Windows open denial", async () => {
  const context = await createPortablePluginFixture("memory");
  const ownerPath = join(context.stateDir, "owner.json");
  await fs.writeFile(ownerPath, "original");
  emulateWindowsOwnerOpen();
  vi.mocked(fs.open).mockImplementationOnce(async () => {
    await fs.rename(ownerPath, `${ownerPath}.old`);
    await fs.writeFile(ownerPath, "replacement");
    throw Object.assign(new Error("Windows pending deletion"), { code: "EPERM" });
  });
  await expect(openLockOwnerFile(ownerPath)).rejects.toMatchObject({ code: "EAGAIN" });
  expect(await fs.readFile(ownerPath, "utf8")).toBe("replacement");
});
