import { updateLiveRegion } from "../../lib/live-region.js";
import { escapeHtml } from "../../lib/text-format.js";
import { greetingLabel } from "./greeting-label.js";

const dateFields = { weekday: "long", month: "long", day: "numeric" };
const dateFormat = new Intl.DateTimeFormat("en-US", dateFields);
const nextUpdates = new WeakMap();

function greetingClock(now, timeZone) {
  if (!timeZone) return { hour: now.getHours(), formatter: dateFormat };
  const formatter = new Intl.DateTimeFormat("en-US", { ...dateFields, timeZone });
  const hour = new Intl.DateTimeFormat("en", { timeZone, hour: "2-digit", hourCycle: "h23" });
  return { hour: Number(hour.format(now)), formatter };
}

// Dashboard refreshes are event-driven. Keep an idle page current at local
// daypart boundaries, including midnight, without polling the Runtime.
function scheduleGreeting(root, now, hour, preferences) {
  const window = root.ownerDocument.defaultView;
  if (!window?.setTimeout || !root.isConnected) return;
  const until = [5, 12, 18, 24].find(boundary => boundary > hour);
  // Selected zones can have fractional offsets and daylight-saving transitions.
  const deadline = preferences.timeZone
    ? now.getTime() + 60_000 - now.getTime() % 60_000
    : new Date(now).setHours(until, 0, 0, 0);
  const scheduled = nextUpdates.get(root);
  if (scheduled?.deadline === deadline && scheduled.preferences === preferences) return;
  if (scheduled) window.clearTimeout(scheduled.timer);
  const timer = window.setTimeout(() => {
    nextUpdates.delete(root);
    if (root.isConnected && !root.closest("[hidden]")) renderHomeGreeting(root, new Date(), preferences);
  }, deadline - now.getTime());
  nextUpdates.set(root, { deadline, timer, preferences });
}

const defaults = Object.freeze({});
export function renderHomeGreeting(root, now = new Date(), preferences = defaults) {
  const { hour, formatter } = greetingClock(now, preferences.timeZone);
  const label = greetingLabel(hour, preferences.firstName);
  const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: preferences.timeZone }).format(now);
  updateLiveRegion(root, `<time datetime="${localDate}">
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M2 21h20M4 17H2m20 0h-2M5 10l1.5 1.5M19 10l-1.5 1.5M16 17a4 4 0 0 0-8 0M12 2v6m-3-3 3 3 3-3"></path>
    </svg>${formatter.format(now)}
  </time><h1 dir="auto">${escapeHtml(label)}</h1>`);
  scheduleGreeting(root, now, hour, preferences);
}
