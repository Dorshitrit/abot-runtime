import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { resolveBundledRuntimeRoot } from "../runtime/plugins/bundled-root.js";

// Browser code runs with the authority of Home. Only reviewed assets from the
// installed runtime package can be served here, independent of project plugins.
const bundledHomeAssets = new Map<string, string>();
function registerAssets(urlDirectory: string, sourceDirectory: string, files: readonly string[]) {
  for (const file of files) bundledHomeAssets.set(`/plugin-home/${urlDirectory}/${file}`, `plugins/${sourceDirectory}/${file}`);
}

const sharedGoogleHomeAssets = ["account-preview.js", "account-tile-state.js", "account-card.js", "account-card.css", "wizard.js", "transport.js"];
registerAssets("gmail", "gmail/home-ui", ["feature.js", "tile.js", "mail-view.js", "home.css", ...sharedGoogleHomeAssets]);
registerAssets("google-calendar/home-ui", "google-calendar/home-ui", ["feature.js", "tile.js", "day-agenda.js", "home.css"]);
registerAssets("gmail/home-ui", "gmail/home-ui", sharedGoogleHomeAssets);

export async function servePluginHomeAsset(
  request: IncomingMessage, response: ServerResponse, pathname: string,
): Promise<boolean> {
  if (!pathname.startsWith("/plugin-home/")) return false;
  const asset = bundledHomeAssets.get(pathname);
  if (!asset) {
    response.writeHead(404).end();
    return true;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" }).end();
    return true;
  }
  const bytes = await readFile(join(resolveBundledRuntimeRoot(), asset)).catch(() => undefined);
  if (!bytes) {
    response.writeHead(404).end();
    return true;
  }
  response.writeHead(200, {
    "content-type": asset.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
    "content-length": bytes.length,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  response.end(request.method === "HEAD" ? undefined : bytes);
  return true;
}
