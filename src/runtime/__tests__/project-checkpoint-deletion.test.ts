import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import { createInMemorySessionStore } from "../adapters/in-memory-session-store.js";
import { listProjectCheckpoints } from "../project-checkpoints/store.js";
import { captureTurnStartCheckpoint } from "../project-checkpoints/turn-start.js";
import { createRuntimeEnvironment } from "../runtime-environment.js";
import { createProjectFixture } from "./support/project-fixture.js";

test("deleting a conversation removes its captured bytes and fences a concurrent capture while keeping sibling history", async () => {
  const fixture = await createProjectFixture();
  const directory = await realpath(await mkdtemp(join(tmpdir(), "abot-checkpoint-deletion-")));
  const backing = createInMemorySessionStore();
  const environment = createRuntimeEnvironment(fixture.config, { sessions: backing });
  const { projects, sessions } = environment.services;
  const { runtimeDir } = fixture.config.paths;
  const events = { event: vi.fn() };
  let release: (() => void) | undefined;
  try {
    await promisify(execFile)("git", ["init", "-q", directory]);
    await writeFile(join(directory, "calibration"), "local calibration");
    if (!projects) throw new Error("The project fixture requires the managed project service.");
    const project = await projects.create({ directory });
    const first = await projects.createSession(project.id);
    const sibling = await projects.createSession(project.id);
    const base = { project, config: fixture.config, events, signal: new AbortController().signal, sessionStore: sessions };
    await captureTurnStartCheckpoint({ ...base, sessionId: first.sessionId, requestId: "initial" });
    await captureTurnStartCheckpoint({ ...base, sessionId: sibling.sessionId, requestId: "sibling" });
    const [initial] = await listProjectCheckpoints(runtimeDir, project, first.sessionId);
    const kept = await listProjectCheckpoints(runtimeDir, project, sibling.sessionId);
    expect(initial?.fileCount).toBe(1);
    expect(kept).toHaveLength(1);

    let reachedWriter!: () => void;
    const inWriter = new Promise<void>(resolve => { reachedWriter = resolve; });
    const ready = new Promise<void>(resolve => { release = resolve; });
    const pending = expect(captureTurnStartCheckpoint({ ...base, sessionId: first.sessionId, requestId: "racing",
      sessionStore: { ...sessions, async getSessionById(id) {
        reachedWriter();
        await ready;
        return sessions.getSessionById(id);
      } },
    })).rejects.toMatchObject({code: "session_deleted"});
    await inWriter;
    const deletion = sessions.deleteSessionWithStats(first.sessionId);
    try {
      await vi.waitFor(async () => expect(await backing.getSessionById(first.sessionId)).toBeNull());
    } finally { release?.(); }
    await pending;
    expect(await deletion).toMatchObject({ deleted: true });
    expect(events.event).not.toHaveBeenCalled();
    expect(await listProjectCheckpoints(runtimeDir, project, first.sessionId)).toEqual([]);
    await expect(lstat(join(runtimeDir, "project-checkpoints", initial!.id))).rejects.toMatchObject({code: "ENOENT"});
    expect(await listProjectCheckpoints(runtimeDir, project, sibling.sessionId)).toEqual(kept);
    expect(await readFile(join(directory, "calibration"), "utf8")).toBe("local calibration");
  } finally {
    release?.();
    await environment.stop();
    await rm(directory, {recursive: true, force: true});
    await fixture.close();
  }
}, 15000);
