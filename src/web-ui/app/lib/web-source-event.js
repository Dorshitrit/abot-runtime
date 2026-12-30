import {
  normalizeLegacyWebSources,
  normalizeWebSources,
} from "./web-sources.js";

function isSuccessfulToolCompletion(message) {
  const name = message.name || message.rawType || message.type;
  return name === "tool.completed" && message.ok === true;
}

export function projectWebSourceEvent(message) {
  if (!isSuccessfulToolCompletion(message)) return null;
  const meta = message.meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  if (Object.hasOwn(meta, "webSources")) {
    return normalizeWebSources(meta.webSources, message.tool);
  }
  return normalizeLegacyWebSources(meta, message.tool);
}
