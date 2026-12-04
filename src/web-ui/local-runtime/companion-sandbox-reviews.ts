import type { IncomingMessage, ServerResponse } from "node:http";
import { isHostIdentifier } from "../../computer-access/companion/protocol.js";
import { connectCompanionSandboxReviews } from "../../computer-access/companion/sandbox-review-client.js";
import { acceptReviewNavigation, consumeConfirmation, denySandboxReview, issueConfirmation } from "./sandbox-review-authority.js";
import { directReviewAddress } from "./sandbox-review-grants.js";
import { form, link, page } from "./sandbox-review-pages.js";

const route = "/web-api/runtime/companion-sandbox-reviews";
type Selection = { hostId: string; connectionId: string; id: string; action: "patch" | "discard" };

function selected(query: URLSearchParams): Selection | undefined {
  if (!query.size) return undefined;
  const hostId = query.get("host"), connectionId = query.get("connection"), id = query.get("id"), action = query.get("action");
  if (query.size !== 4 || !isHostIdentifier(hostId) || !isHostIdentifier(connectionId) ||
      !id || !/^[a-f0-9]{64}$/u.test(id) || (action !== "patch" && action !== "discard"))
    throw new Error("companion_review_reference");
  return { hostId, connectionId, id, action };
}

function proposalUrl(item: Selection) {
  return route + "?" + new URLSearchParams({host: item.hostId, connection: item.connectionId, id: item.id, action: item.action});
}

function recoveryMessage(error: unknown) {
  switch (error instanceof Error && error.message) {
    case "companion_review_disconnected": return "Connect the paired computer, then open this list again.";
    case "companion_review_update_required": return "Update the Companion in Computer access, then open this list again.";
    case "companion_review_connection_changed": return "The computer connection changed. Reopen the list to select a proposal on the current connection.";
    case "companion_review_busy": return "Another download is in progress. Wait for it to finish, then try again.";
    default: return "Reopen the list to see which proposals are still available.";
  }
}

export async function handleCompanionSandboxReviews(
  req: IncomingMessage, res: ServerResponse, url: URL, root: string, allowPublishedLoopback = false,
  connect = connectCompanionSandboxReviews,
): Promise<void> {
  const address = await acceptReviewNavigation(req, res, url, JSON.stringify(["companion", root]), route, allowPublishedLoopback);
  if (!address) return;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  try {
    const item = selected(url.searchParams);
    const confirmation = (selection: Selection) => JSON.stringify([root, address(proposalUrl(selection), "POST")]);
    if (req.method !== (item?.action === "discard" ? "POST" : "GET")) {
      res.statusCode = 405;
      res.end(page("Unavailable action", ""));
      return;
    }
    if (item?.action === "discard" && !await consumeConfirmation(req, confirmation(item))) {
      denySandboxReview(res);
      return;
    }
    const peer = await connect(root, item && {hostId: item.hostId, connectionId: item.connectionId});
    const { signal } = controller;
    if (!item) {
      const reviews = await peer.list(signal);
      const rows = reviews.map(({id, createdAt, fileCount}) => {
        const selection = {hostId: peer.hostId, connectionId: peer.connectionId, id};
        const discard: Selection = {...selection, action: "discard"};
        const token = issueConfirmation(confirmation(discard));
        const label = createdAt + " · " + fileCount + (fileCount === 1 ? " file" : " files") + " · " + id.slice(0, 12);
        return "<li>" + link(address(proposalUrl({...selection, action: "patch"})), "Download patch · " + label) +
          form(address(proposalUrl(discard), "POST"), token, "Discard saved proposal") + "</li>";
      });
      res.end(page("Changes on the paired computer", rows.length ? "<ul>" + rows.join("") + "</ul>" : "<p>No saved proposals.</p>", address !== directReviewAddress));
    } else if (item.action === "patch") {
      const patch = await peer.download(item.id, signal);
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", 'attachment; filename="companion-' + item.id.slice(0, 12) + '.patch"');
      res.end(patch);
    } else {
      await peer.discard(item.id, signal);
      res.setHeader("referrer-policy", "no-referrer");
      res.writeHead(303, {location: address(route)});
      res.end();
    }
  } catch (error) {
    if (res.destroyed) return;
    res.statusCode = error instanceof Error && error.message === "companion_review_reference" ? 404 : 409;
    res.end(page("Companion review unavailable", "<p>" + recoveryMessage(error) + "</p>" + link(address(route), "Reopen saved proposals")));
  } finally {
    res.off("close", cancel);
  }
}
