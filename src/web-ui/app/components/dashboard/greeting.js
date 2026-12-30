import { updateLiveRegion } from "../../lib/live-region.js";

const dateFormat = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" });
const nextUpdates = new WeakMap();

function localGreeting(hour) {
  if (hour < 5) return { label: "Good evening.", until: 5 };
  if (hour < 12) return { label: "Good morning.", until: 12 };
  if (hour < 18) return { label: "Good afternoon.", until: 18 };
  return { label: "Good evening.", until: 24 };
}

// Dashboard refreshes are event-driven. Keep an idle page current at local
// daypart boundaries, including midnight, without polling the Runtime.
function scheduleGreeting(root, now, until) {
  const window = root.ownerDocument.defaultView;
  if (!window?.setTimeout || !root.isConnected) return;
  const deadline = new Date(now).setHours(until, 0, 0, 0);
  const scheduled = nextUpdates.get(root);
  if (scheduled?.deadline === deadline) return;
  if (scheduled) window.clearTimeout(scheduled.timer);
  const timer = window.setTimeout(() => {
    nextUpdates.delete(root);
    if (root.isConnected && !root.closest("[hidden]")) renderHomeGreeting(root);
  }, deadline - now.getTime());
  nextUpdates.set(root, { deadline, timer });
}

export function renderHomeGreeting(root, now = new Date()) {
  const { label, until } = localGreeting(now.getHours());
  const localDate = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(value => String(value).padStart(2, "0")).join("-");
  updateLiveRegion(root, `<time datetime="${localDate}">
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M2 21h20M4 17H2m20 0h-2M5 10l1.5 1.5M19 10l-1.5 1.5M16 17a4 4 0 0 0-8 0M12 2v6m-3-3 3 3 3-3"></path>
    </svg>${dateFormat.format(now)}
  </time><h1>${label}</h1>`);
  scheduleGreeting(root, now, until);
}
