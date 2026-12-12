import {lstat, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, expect, test, vi} from "vitest";
import {createLocalRuntimeOwner} from "../local-host/app-owner.js";
import {createLocalAgentsClient} from "../local-host/client-agents.js";
import {makeOwnerControlPeer} from "./support/local-runtime-owner-peer.js";
import {createSchedulerRuntimeFixture} from "./support/scheduler-runtime-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
});

async function fixture(beforeOpen?: (directory: string) => Promise<void>) {
  const base = await createSchedulerRuntimeFixture("execution-agent-v1");
  cleanups.push(base.dispose);
  await base.application.stop();
  const directory = join(base.config.paths.runtimeDir, "agents");
  await beforeOpen?.(directory);
  const owner = await createLocalRuntimeOwner(base.config);
  cleanups.push(async () => { await owner.stop(); await owner.whenIdle?.(); });
  const {peer} = makeOwnerControlPeer("pristine-workspace");
  const client = createLocalAgentsClient((method, args) => owner.call(method, args, peer));
  return {client, owner, directory};
}

test("initial Web projections leave Agent storage absent; a subsequent explicit workspace request creates ABot", async () => {
  const {client, owner, directory} = await fixture();
  const stateFile = join(directory, "state.json");
  const changes: unknown[] = [];
  const unsubscribe = owner.subscribe(event => {
    if (event && typeof event === "object" && "type" in event && event.type === "agents.changed") changes.push(event);
  });
  try {
    await expect(lstat(stateFile)).rejects.toMatchObject({code:"ENOENT"});
    const prior = [{agentId:"former",messages:3,traces:1}];
    expect(await client.projection.attention(prior,0)).toEqual({revision:0,cursors:[],entries:[]});
    expect(await client.projection.notifications!({attention:prior,waits:[],approvals:["gone"]},0))
      .toEqual({cursor:{attention:[],waits:[],approvals:[]},entries:[]});
    expect(await client.projection.pending()).toEqual([]);
    expect(await client.isBusy()).toBe(false);
    expect(changes).toEqual([]);
    await expect(lstat(stateFile)).rejects.toMatchObject({code:"ENOENT"});
    expect((await client.application.snapshot()).agents.map(detail => detail.agent.id)).toEqual(["abot"]);
    expect((await lstat(stateFile)).isFile()).toBe(true);
    expect(changes.length).toBeGreaterThan(0);
    expect((await client.projection.attention([],0)).cursors.map(cursor => cursor.agentId)).toEqual(["abot"]);
  } finally { unsubscribe(); }
});

test("a state lookup failure other than missing data is not an empty Agent projection", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const {client, directory} = await fixture(path => writeFile(path, "invalid agents directory"));
  await expect(client.projection.attention([],0)).rejects.toThrow();
  expect((await lstat(directory)).isFile()).toBe(true);
});
