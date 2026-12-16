import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import gmail from "../account/connection.cjs";
import { createGmailHomeService } from "../source/home-service.js";
import calendar from "../../google-calendar/account/connection.cjs";
import { createCalendarHomeService } from "../../google-calendar/source/home-service.js";

if (process.platform === "win32") vi.setConfig({ testTimeout: 60_000 });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

const products = [
  { name: "Gmail", store: gmail, make(root: string, fetchImpl: typeof fetch) {
    const service = createGmailHomeService(root, { fetchImpl });
    return { ...service, preview: service.inbox };
  } },
  { name: "Calendar", store: calendar, make(root: string, fetchImpl: typeof fetch) {
    const service = createCalendarHomeService(root, { fetchImpl });
    return { ...service, preview: service.upcoming };
  } },
];
const grant = { clientId: "desktop.apps.googleusercontent.com", refreshToken: "fixture-refresh" };

function googleData(request: string, label: string) {
  const data = request === "search_threads"
    ? { threads: [{ id: "thread", messages: [{ id: "mail", labelIds: ["INBOX"], subject: label }] }] }
    : { events: [1, 2, 3].map(day => ({
      id: "event" + day, summary: label, start: { dateTime: "2099-01-0" + day + "T09:00:00Z" },
    })) };
  return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: data } });
}

describe.each(products)("$name Home preview", ({ store, make }) => {
  let root: string;
  let service: ReturnType<typeof make>;
  let tokenCalls: number, dataCalls: number;
  let serve: (operation: string, signal: AbortSignal) => Promise<Response>;
  beforeEach(() => {
    tokenCalls = dataCalls = 0;
    root = mkdtempSync(join(tmpdir(), "google-home-preview-"));
    serve = async operation => googleData(operation, "Current");
    service = make(root, async (_url, init) => {
      if (init?.body instanceof URLSearchParams) {
        tokenCalls++;
        return Response.json({ token_type: "Bearer", access_token: "local-fixture" });
      }
      dataCalls++;
      return serve(JSON.parse(String(init?.body)).params.name, init!.signal!);
    });
  });
  afterEach(() => {
    service.dispose();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  async function connect() {
    await store.completeConnect(root, await store.beginConnect(root), grant);
    const account = await store.inspectConnection(root);
    if (!account.connected) throw new Error("Missing fixture account");
    return account.identity;
  }

  it.runIf(process.platform === "darwin")("retires an in-flight preview on account replacement without opening native watchers", async () => {
    const first = await connect();
    const watch = vi.spyOn(fs, "watch").mockImplementation(() => { throw new Error("unexpected native watcher"); });
    const started = deferred();
    const release = deferred();
    let active!: AbortSignal;
    serve = async (operation, signal) => {
      active = signal;
      started.resolve();
      await release.promise;
      return googleData(operation, "Former");
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const rejected = expect(service.preview(first)).rejects.toThrow();
      await started.promise;
      const second = await connect();
      expect(second).not.toBe(first);
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(active.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(900);
      expect(vi.getTimerCount()).toBe(0);
      expect(watch).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("shares an in-flight Google read after navigation, and reuses it through the five-minute boundary", async () => {
    const identity = await connect();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const started = deferred();
    const release = deferred();
    serve = async operation => {
      started.resolve();
      await release.promise;
      return googleData(operation, "Current");
    };
    const viewer = new AbortController();
    const leaving = service.preview(identity, viewer.signal);
    const rejected = expect(leaving).rejects.toThrow();
    await started.promise;
    viewer.abort();
    await rejected;
    const returned = service.preview(identity);
    const otherTab = service.preview(identity);
    release.resolve();
    expect(await returned).toEqual(await otherTab);
    now += 299_999;
    expect(await service.preview(identity)).toEqual(await returned);
    expect([tokenCalls, dataCalls]).toEqual([1, 1]);
    now++;
    await service.preview(identity);
    expect([tokenCalls, dataCalls]).toEqual([2, 2]);
  });

  it("keeps failed attempts within the same budget and withholds data once the grant is lost", async () => {
    const identity = await connect();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    expect(JSON.stringify(await service.preview(identity))).toContain("Current");
    now += 300_000;
    serve = async () => new Response(null, { status: 401 });
    await expect(service.preview(identity)).rejects.toMatchObject({ httpStatus: 401 });
    now += 299_999;
    await expect(service.preview(identity)).rejects.toMatchObject({ httpStatus: 401 });
    expect([tokenCalls, dataCalls]).toEqual([2, 2]);
    now++;
    serve = async () => new Response(null, { status: 429 });
    await expect(service.preview(identity)).rejects.toMatchObject({ httpStatus: 502 });
    await expect(service.preview(identity)).rejects.toMatchObject({ httpStatus: 502 });
    expect([tokenCalls, dataCalls]).toEqual([3, 3]);
  });

  it("revalidates private credentials even when a preview has already succeeded", async () => {
    const identity = await connect();
    await service.preview(identity);
    const directory = store === gmail ? "gmail-connection" : "google-calendar-connection";
    writeFileSync(join(root, ".runtime", directory, "credentials-" + identity + ".json"), "{}");
    await expect(service.preview(identity)).rejects.toMatchObject({ httpStatus: 403 });
    expect([tokenCalls, dataCalls]).toEqual([1, 1]);
  });

  if (process.platform !== "win32" || store !== gmail) {
    it("rejects a retired grant from another process and never returns a former account's cached data", async () => {
      const stops: ReturnType<typeof vi.fn<() => void>>[] = [];
      const observe = store.observeConnectionIdentity;
      vi.spyOn(store, "observeConnectionIdentity").mockImplementation((path, onChange) => {
        const stop = vi.fn(observe(path, onChange));
        stops.push(stop);
        return stop;
      });
      const first = await connect();
      expect(JSON.stringify(await service.preview(first))).toContain("Current");
      await store.disconnect(root, first);
      // No status or preview has polled since the out-of-band change.
      await vi.waitFor(() => expect(stops[0]).toHaveBeenCalledOnce(), { timeout: 5_000 });
      await expect(service.preview(first)).rejects.toMatchObject({ httpStatus: 409 });
      const second = await connect();
      serve = async operation => googleData(operation, "Replacement");
      expect(JSON.stringify(await service.preview(second))).toContain("Replacement");
      await expect(service.preview(first)).rejects.toMatchObject({ httpStatus: 409 });
      expect(JSON.stringify(await service.preview(second))).not.toContain("Current");
      expect([tokenCalls, dataCalls]).toEqual([2, 2]);
      service.dispose();
      expect(stops[1]).toHaveBeenCalledOnce();
    });
  }
});

it("releases the local fallback timer when native grant notifications are unavailable", () => {
  const root = mkdtempSync(join(tmpdir(), "preview-watcher-"));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const check = vi.fn();
  // A never-connected root has no account directory to watch.
  const release = gmail.observeConnectionIdentity(root, check);
  try {
    vi.advanceTimersByTime(1_000);
    expect(check).toHaveBeenCalledOnce();
    release();
    vi.advanceTimersByTime(5_000);
    expect(check).toHaveBeenCalledOnce();
  } finally {
    release();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});
