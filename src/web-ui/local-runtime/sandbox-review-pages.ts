import type { listSandboxReviews, readSandboxReview } from "../../runtime/command-sandbox/review/store.js";

import { directReviewAddress, type ReviewAddress } from "./sandbox-review-grants.js";

type Summary = Awaited<ReturnType<typeof listSandboxReviews>>[number];
type Review = Awaited<ReturnType<typeof readSandboxReview>>;
export const reviewRoute = "/web-api/runtime/sandbox-reviews";
type Action = "apply" | "discard";

export function reviewUrl(environment: string, id?: string, file?: number, action?: Action | "patch" | "download") {
  const query = new URLSearchParams({environment});
  if (id) query.set("id", id);
  if (file !== undefined) query.set("file", String(file));
  if (action) query.set("action", action);
  return reviewRoute + "?" + query.toString();
}
function esc(text: string) {
  return text.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069]/gu, char =>
    "[U+" + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0") + "]").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
export function link(url: string, label: string) {
  return '<a href="' + esc(url) + '" referrerpolicy="no-referrer">' + esc(label) + "</a>";
}
export function form(url: string, nonce: string, label: string) {
  return '<form method="post" action="' + esc(url) + '"><input type="hidden" name="confirmation" value="' +
    esc(nonce) + '"><button type="submit">' + esc(label) + "</button></form>";
}
export function page(title: string, body: string, hideHeading = false): string {
  return '<!doctype html><html lang="en" data-sandbox-review-page><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc(title) + '</title><style>' +
    ':root{color-scheme:light dark;--review-bg:#fff;--review-text:#172433;--review-accent:#1657a2;--review-line:#bcc6cf;--review-fill:#f1f4f6}' +
    '@media(prefers-color-scheme:dark){:root{--review-bg:#0d151e;--review-text:#e7f1f7;--review-accent:#82d4c2;--review-line:#2c4151;--review-fill:#233547}}' +
    'body{font:1rem/1.5 var(--font-ui,system-ui,sans-serif);max-width:72rem;margin:0 auto;padding:1rem;color:var(--text,var(--review-text));background:var(--panel,var(--bg,var(--review-bg)))}' +
    'a{color:var(--accent,var(--review-accent))}li{margin:.5rem 0}button{font:inherit;color:inherit;padding:.4rem .8rem;cursor:pointer;background:var(--control-fill,var(--review-fill));border:1px solid var(--line,var(--review-line));border-radius:.4rem}' +
    'pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid var(--line,var(--review-line));padding:.8rem}h1,h2{color:var(--text-strong,var(--review-text));margin:.25rem 0 .75rem;line-height:1.24}h1{font-size:1.25rem}h2{font-size:1.1rem}code{overflow-wrap:anywhere}form{margin:.65rem 0}' +
    '.sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}</style>' +
    '<main><h1' + (hideHeading ? ' class="sr-only"' : '') + '>' + esc(title) + "</h1>" + body + "</main></html>";
}
export function listPage(environment: string, reviews: Summary[], address: ReviewAddress = directReviewAddress): string {
  return page("Sandbox changes", reviews.length
    ? "<ul>" + reviews.map(review => "<li>" + link(address(reviewUrl(environment, review.id)), review.sourceRoot || "Temporary session files") +
        " · " + esc(review.createdAt) + " · " + review.count + (review.count === 1 ? " file" : " files") + "</li>").join("") + "</ul>"
    : "<p>No sandbox changes are waiting for review.</p>", address !== directReviewAddress);
}
export function detailPage(environment: string, review: Review, index: number | undefined, issue: (action: Action, file?: number) => string, address: ReviewAddress = directReviewAddress) {
  const at = (file?: number, action?: Action | "patch" | "download") => address(reviewUrl(environment, review.id, file, action),
    action === "apply" || action === "discard" ? "POST" : "GET");
  let body = link(address(reviewUrl(environment)), "All sandbox changes") +
    (review.exportOnly ? "<p>Temporary session files. Choose a file to save a copy to your computer.</p>" :
      "<p>Project <code>" + esc(review.sourceRoot) + "</code></p>") +
    "<p>Created " + esc(review.createdAt) + "</p>" + link(at(undefined, "patch"), review.pendingPatch ? "Download patch for remaining changes" : "Download full Git patch");
  if (index === undefined) {
    body += "<ul>" + review.files.map((file, number) => "<li>" + link(at(number), file.path) + " · " +
      (review.exportOnly ? "available for download" :
        (file.rename ? "rename" : file.before === null ? "new" : file.after === null ? "deleted" : "modified") + " · " +
        (file.status === "applying" ? "outcome unconfirmed" : file.status)) + "</li>").join("") + "</ul>";
    if (review.exportOnly) return page("Temporary session files", body + form(at(undefined, "discard"), issue("discard"), "Discard temporary files"));
    body += form(at(undefined, "discard"), issue("discard"), "Discard stored proposal") +
      "<p>Discarding removes this saved review. Files you already applied stay in your project.</p>";
  } else {
    const file = review.files[index];
    if (!file) throw new Error("sandbox_review_reference");
    body += "<p>" + link(at(), "All files") + "</p><h2>" + esc(file.path) + "</h2>";
    if (file.rename) body += "<p>Rename <code>" + esc(file.rename.from) + "</code> to <code>" + esc(file.rename.to) + "</code></p>";
    function contents(label: string, text: string | null, executable: boolean) {
      return "<h3>" + label + "</h3>" + (text === null ? "<p>File absent</p>" :
        "<p>" + Buffer.byteLength(text) + " bytes · " + (executable ? "executable" : "regular file") +
        (text.endsWith("\n") ? " · ends with newline" : " · no final newline") + "</p><pre><code>" + esc(text) + "</code></pre>");
    }
    if (review.exportOnly) return page("Temporary session file", body + contents("Contents", file.after, file.executable) +
      link(at(index, "download"), "Download file") + "<p>To choose a folder, use your browser’s Save link as option.</p>");
    body += contents("Original", file.before, file.wasExecutable) + contents("Proposed", file.after, file.executable);
    if (file.status === "applied") body += "<p>This file was applied.</p>";
    else if (file.status === "applying") body += "<p>The outcome of a previous apply could not be confirmed. Inspect this file in your project.</p>";
    else if (file.downloadOnly) body += "<p>" + esc(file.downloadOnly) + ". Use the Git patch to apply this change.</p>";
    else {
      const label = file.rename ? "Apply this rename to my project" : file.after === null ? "Delete this file from my project" : "Apply this file to my project";
      body += form(at(index, "apply"), issue("apply", index), label);
      if (file.before !== null && file.after !== null && !file.rename) body += "<p>Applying replaces the file after checking its saved version and contents. Close other editors writing this file first. Use the Git patch for files with custom metadata you need to preserve.</p>";
    }
  }
  return page("Review sandbox changes", body);
}
