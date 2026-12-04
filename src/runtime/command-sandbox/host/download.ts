import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

export async function downloadPinnedImage(path: string, source: string, digest: string, maxBytes: number, hosts: string[]) {
  let url = new URL(source);
  const signal = AbortSignal.timeout(15 * 60_000);
  for (let remaining = 5; remaining > 0; remaining--) {
    if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) break;
    const response = await fetch(url, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get("location"); await response.body?.cancel();
      if (!next) break;
      url = new URL(next, url); continue;
    }
    if (response.status !== 200 || !response.body) { await response.body?.cancel(); break; }
    const reader = response.body.getReader();
    const file = await open(path, "wx", 0o600);
    try {
      const hash = createHash("sha256");
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > maxBytes) throw new Error("guest_image_invalid");
        hash.update(chunk.value); await file.writeFile(chunk.value);
      }
      if (hash.digest("hex") !== digest) throw new Error("guest_image_invalid");
      return;
    } finally {
      try { await reader.cancel(); } finally { reader.releaseLock(); await file.close(); }
    }
  }
  throw new Error("guest_image_unavailable");
}
