import { isDeepStrictEqual } from "node:util";
import { TableError, type AgentNotes, type AgentPreferences, type Fields } from "./contracts.js";
import { fields, list, text } from "./validation.js";

const preferenceKeys = ["firstName", "preferredLanguage", "timeZone", "responseStyle"];
const languages = new Intl.DisplayNames("en", { type: "language", fallback: "none" });
const responseStyles = ["concise", "detailed", "step_by_step", "technical"] as const;

function isResponseStyle(value: unknown): value is AgentPreferences["responseStyle"] {
  return responseStyles.some(style => style === value);
}

function checkedFirstName(input: unknown) {
  const value = text(input, "First name", 110);
  if (!value || value !== value.trim() || [...value].length > 55 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TableError("invalid_first_name", "Enter a first name on one line, up to 55 characters.");
  }
  return value;
}

function checkedLanguage(input: unknown) {
  const value = text(input, "Preferred language", 2);
  if (!/^[a-z]{2}$/.test(value) || !languages.of(value)) {
    throw new TableError("invalid_language", "Choose a supported language.");
  }
  return value;
}

function checkedZone(input: unknown) {
  const value = text(input, "Time zone", 128);
  try {
    // Some JavaScript engines also accept fixed numeric offsets, which lack DST rules.
    if (!/^[A-Za-z]/.test(value)) throw new RangeError();
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    throw new TableError("invalid_time_zone", "Choose an IANA time zone.");
  }
}

export function parsePreferences(input: unknown): AgentPreferences {
  const value = fields(input, preferenceKeys);
  const result: AgentPreferences = {};
  if (Object.hasOwn(value, "firstName")) result.firstName = checkedFirstName(value.firstName);
  if (Object.hasOwn(value, "preferredLanguage")) result.preferredLanguage = checkedLanguage(value.preferredLanguage);
  if (Object.hasOwn(value, "timeZone")) result.timeZone = checkedZone(value.timeZone);
  if (!Object.hasOwn(value, "responseStyle")) return result;
  if (!isResponseStyle(value.responseStyle)) throw new TableError("invalid_response_style", "Choose a response style.");
  result.responseStyle = value.responseStyle;
  return result;
}

function sharedProfileId(raw: unknown) {
  const value = text(raw, "Model profile ID", 512);
  if (!value || value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TableError("invalid_profile_id", "Choose a model profile.");
  }
  return value;
}

export function parseSharedProfiles(input: unknown) {
  const ids = list(input, "Shared profiles", 0, 1024).map(sharedProfileId);
  if (new Set(ids).size !== ids.length) throw new TableError("duplicate_profile", "Choose each model profile once.");
  return ids.sort();
}

/** The owner replaces a whole setting. An omitted setting survives every edit. */
export function noteSettingsChange(input: Fields, previous: AgentNotes) {
  const preferences = Object.hasOwn(input, "preferences") ? parsePreferences(input.preferences) : previous.preferences;
  const sharedWith = Object.hasOwn(input, "sharedWith") ? parseSharedProfiles(input.sharedWith) : previous.sharedWith;
  const preferencesChanged = !isDeepStrictEqual(previous.preferences ?? {}, preferences ?? {});
  const sharingChanged = !isDeepStrictEqual(previous.sharedWith ?? [], sharedWith ?? []);
  const settings = {
    ...(preferences && Object.keys(preferences).length ? { preferences } : {}),
    ...(sharedWith?.length ? { sharedWith } : {}),
  };
  const addsGrant = sharedWith?.some(id => !previous.sharedWith?.includes(id));
  const cleanup = !addsGrant && (!preferencesChanged || !settings.preferences);
  return { settings, changed: preferencesChanged || sharingChanged, cleanup };
}

export function homePreferences({ preferences }: AgentNotes) {
  const { firstName, preferredLanguage, timeZone } = preferences ?? {};
  return { preferences: {
    ...(firstName && { firstName }),
    ...(preferredLanguage && { preferredLanguage }),
    ...(timeZone && { timeZone }),
  } };
}

export type NotesReader =
  | { policy: "execution-agent-v1" }
  | { policy: "supervisor-worker-v1"; profileId: string };

function canReadSummary(reader: NotesReader, record: AgentNotes) {
  if (reader.policy === "execution-agent-v1") return true;
  return reader.policy === "supervisor-worker-v1" && record.sharedWith?.includes(reader.profileId);
}

/** Called only through the granted environment binding. Never return profile IDs or details. */
export function sharedPersonalization(reader: NotesReader, record: AgentNotes) {
  if (!canReadSummary(reader, record)) return;
  const { preferences, notes } = record;
  if (!preferences && !notes) return;
  return { notes, ...(preferences && { preferences }) };
}
