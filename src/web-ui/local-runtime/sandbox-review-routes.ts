import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { applySandboxReviewFile, discardSandboxReview, downloadSandboxPatch,
  listSandboxReviews, readSandboxReview } from "../../runtime/command-sandbox/review/store.js";
import { acceptReviewNavigation, consumeConfirmation, denySandboxReview, issueConfirmation } from "./sandbox-review-authority.js";
import { detailPage, listPage, page, reviewUrl } from "./sandbox-review-pages.js";
import { sandboxReviewBackupAccess } from "./sandbox-review-backup.js";
import type { RuntimeEnvironment } from "./contracts.js";

export async function handleSandboxReviews(
  route: string, req: IncomingMessage, res: ServerResponse, url: URL, environment: string,
  runtimeDirectory: (environment: string) => string,
  services?: (environment: string) => RuntimeEnvironment["services"],
): Promise<boolean> {
  if (route !== "runtime/sandbox-reviews") return false;
  const address = await acceptReviewNavigation(req, res, url, JSON.stringify(["local", environment]), reviewUrl(environment));
  if (!address) return true;
  const { searchParams } = url;
  try {
    for (const key of searchParams.keys()) {
      if (!["id", "file", "environment", "action"].includes(key) || searchParams.getAll(key).length !== 1)
        throw new Error("sandbox_review_reference");
    }
    const id = searchParams.get("id"), file = searchParams.get("file"), action = searchParams.get("action");
    if ((id !== null && !/^[a-f0-9]{64}$/u.test(id)) || (file !== null && !/^(?:0|[1-9]\d{0,2})$/u.test(file)) ||
        (!id && (file !== null || action !== null))) throw new Error("sandbox_review_reference");
    const index = file === null ? undefined : Number(file);
    const state = join(runtimeDirectory(environment), "command-sandbox");
    const binding = (name: "apply" | "discard", number?: number) => JSON.stringify([state, address(reviewUrl(environment, id!, number, name), "POST")]);
    if (req.method === "GET" && !action) {
      res.end(id ? detailPage(environment, await readSandboxReview(state, id, index), index,
        (name, number) => issueConfirmation(binding(name, number)), address) : listPage(environment, await listSandboxReviews(state), address));
    } else if (req.method === "GET" && id && action === "patch" && index === undefined) {
      const patch = await downloadSandboxPatch(state, id);
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", 'attachment; filename="sandbox-' + id.slice(0, 12) + '.patch"');
      res.end(Buffer.from(patch));
    } else if (req.method === "GET" && id && action === "download" && index !== undefined) {
      const review = await readSandboxReview(state, id);
      const file = review.files[index];
      if (!review.exportOnly || !file || file.after === null) throw new Error("sandbox_review_reference");
      const name = encodeURIComponent(file.path.split("/").at(-1)!).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", "attachment; filename*=UTF-8''" + name);
      res.end(Buffer.from(file.after));
    } else if (req.method === "POST" && id && (action === "apply" || action === "discard") &&
        (action === "apply" ? index !== undefined : index === undefined)) {
      if (!await consumeConfirmation(req, binding(action, index))) { denySandboxReview(res); return true; }
      if (action === "apply") await applySandboxReviewFile(state, id, index!, services && sandboxReviewBackupAccess(services(environment)));
      else await discardSandboxReview(state, id);
      res.setHeader("referrer-policy", "no-referrer");
      res.writeHead(303, {location: address(reviewUrl(environment, action === "apply" ? id : undefined, index))});
      res.end();
    } else { res.statusCode = 405; res.end(page("Unavailable action", "")); }
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    const invalid = code === "sandbox_review_reference" || (error as NodeJS.ErrnoException)?.code === "ENOENT";
    res.statusCode = invalid ? 404 : 409;
    res.end(page("Sandbox review unavailable", invalid ? "<p>This proposal or file is unavailable.</p>" :
      code === "sandbox_review_metadata" ? "<p>Use the downloadable Git patch. This file has metadata or access permissions the direct apply operation cannot preserve.</p>" :
      "<p>Refresh the review and check the current project file before trying again. A changed original or an unconfirmed earlier write requires manual inspection.</p>"));
  }
  return true;
}
