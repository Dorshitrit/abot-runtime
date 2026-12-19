import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  parsePluginInstallSource,
  PluginInstallError,
  type PluginInstallSource,
} from "../../../plugin-contract/install-source.js";
import {
  createPublicHttpClient,
  type PublicHttpClient,
} from "../../../shared/public-http/public-http.js";
import { isRecord } from "../../config/utils.js";
import { requirePrivateConfigurationDirectory } from "../configuration-store.js";
import { discoverAgentPluginManifests } from "../manifest-discovery.js";
import { installedPluginPackage } from "./installed-package.js";

const CATALOG_URL = "https://abot-ai.com/api/v1/marketplace/plugins";
const CATALOG_BYTES = 4 * 1024 * 1024;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CACHE_NAME = "plugin-update-catalog.json";

type Listing = PluginInstallSource & {
  pluginId: string;
  ref: string;
  version?: string;
};
type Catalog = { checkedAt: number; plugins: Listing[] };
type Update = {
  pluginId: string;
  status: "available" | "current" | "unlisted" | "different";
  installedRef: string;
  ref?: string;
  version?: string;
};

function readListing(entry: unknown): Listing[] {
  if (!isRecord(entry) || typeof entry.pluginId !== "string") return [];
  if (typeof entry.ref !== "string" || !/^[a-f0-9]{40}$/u.test(entry.ref))
    return [];
  try {
    const source = parsePluginInstallSource(entry);
    const version = entry.version;
    return [
      {
        ...source,
        ref: entry.ref,
        pluginId: entry.pluginId,
        ...(typeof version === "string" && version.length <= 128 && version
          ? { version }
          : {}),
      },
    ];
  } catch {
    // Invalid or unpinned entries cannot serve as update candidates.
    return [];
  }
}

function listings(payload: unknown): Listing[] {
  if (!isRecord(payload) || !Array.isArray(payload.plugins))
    throw new Error("Invalid Marketplace response");
  return payload.plugins.flatMap(readListing);
}

function installedListings(root: string): Listing[] {
  return discoverAgentPluginManifests(root).flatMap((plugin) => {
    const installed = installedPluginPackage(root, plugin);
    if (!installed) return [];
    return [
      {
        ...installed.receipt.source,
        pluginId: plugin.manifest.name,
        version: plugin.manifest.version,
      },
    ];
  });
}

// Manifest versions are optional free text. Only order stable numeric triples.
function versionOrder(candidate?: string, installed?: string): number {
  const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
  if (
    !candidate ||
    !installed ||
    !stable.test(candidate) ||
    !stable.test(installed)
  )
    return 0;
  const left = candidate.split(".");
  const right = installed.split(".");
  for (let index = 0; index < left.length; index++) {
    if (left[index] === right[index]) continue;
    const length = left[index].length - right[index].length;
    if (length) return length;
    return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

function compareListing(installed: Listing, catalog: Catalog): Update {
  const identity = {
    pluginId: installed.pluginId,
    installedRef: installed.ref,
  };
  const matches = catalog.plugins.filter(
    (item) =>
      item.pluginId === installed.pluginId &&
      item.repository === installed.repository &&
      item.path === installed.path,
  );
  // The public feed may be limited. A missing match never means up to date.
  if (matches.length !== 1) return { ...identity, status: "unlisted" };
  const { ref, version } = matches[0];
  if (ref === installed.ref) return { ...identity, status: "current" };
  const order = versionOrder(version, installed.version);
  if (order < 0) return { ...identity, status: "different", version };
  return {
    ...identity,
    status: order > 0 ? "available" : "different",
    ref,
    version,
  };
}

function fresh(checkedAt: number): boolean {
  const age = Date.now() - checkedAt;
  return age >= 0 && age < CHECK_INTERVAL_MS;
}

async function readCache(root: string): Promise<Catalog | undefined> {
  try {
    requirePrivateConfigurationDirectory(root);
    const file = join(root, ".runtime", CACHE_NAME);
    const info = await lstat(file);
    if (!info.isFile() || info.size > CATALOG_BYTES) return;
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!isRecord(value) || typeof value.checkedAt !== "number") return;
    if (!fresh(value.checkedAt)) return;
    return { checkedAt: value.checkedAt, plugins: listings(value) };
  } catch {
    return undefined;
  }
}

async function saveCache(root: string, catalog: Catalog): Promise<void> {
  const directory = join(root, ".runtime");
  requirePrivateConfigurationDirectory(root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  requirePrivateConfigurationDirectory(root);
  const file = join(directory, CACHE_NAME);
  const temporary = file + "." + randomUUID();
  await writeFile(temporary, JSON.stringify(catalog), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function unavailable(): PluginInstallError {
  return new PluginInstallError(
    "plugin_update_check_failed",
    "Could not check for plugin updates. Try again later.",
    502,
  );
}

export class PluginUpdateChecker {
  private readonly pending = new Map<string, Promise<Catalog>>();
  private readonly cache = new Map<string, Catalog>();
  private readonly retryAfter = new Map<string, number>();

  constructor(
    private readonly client: PublicHttpClient = createPublicHttpClient(),
  ) {}

  async check(
    rootDir: string,
    manual: boolean,
  ): Promise<{
    checkedAt: number;
    updates: Update[];
  }> {
    const root = realpathSync(rootDir);
    const installed = installedListings(root);
    if (!installed.length) return { checkedAt: Date.now(), updates: [] };
    const catalog = await this.catalog(root, manual);
    return {
      checkedAt: catalog.checkedAt,
      updates: installed.map((plugin) => compareListing(plugin, catalog)),
    };
  }

  private async catalog(root: string, manual: boolean): Promise<Catalog> {
    if (!manual) {
      const saved = this.cache.get(root) ?? (await readCache(root));
      if (saved && fresh(saved.checkedAt)) return saved;
      if (Date.now() < (this.retryAfter.get(root) ?? 0)) throw unavailable();
    }
    const pending = this.pending.get(root);
    if (pending) return pending;
    const request = this.refresh(root).finally(() => this.pending.delete(root));
    this.pending.set(root, request);
    return request;
  }

  private async refresh(root: string): Promise<Catalog> {
    try {
      const result = await this.client.get({
        url: CATALOG_URL,
        headers: { Accept: "application/json" },
        followRedirects: false,
        timeoutMs: 10_000,
        maxBytes: CATALOG_BYTES,
      });
      if (result.status !== 200 || result.partialContent) throw unavailable();
      const plugins = listings(
        JSON.parse(Buffer.from(result.body).toString("utf8")),
      );
      const catalog = { checkedAt: Date.now(), plugins };
      this.retryAfter.delete(root);
      this.cache.set(root, catalog);
      // Cache only public metadata, never installed plugin identities or settings.
      await saveCache(root, catalog).catch(() => undefined);
      return catalog;
    } catch {
      this.retryAfter.set(root, Date.now() + 5 * 60_000);
      throw unavailable();
    }
  }
}
