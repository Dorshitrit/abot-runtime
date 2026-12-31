const preferenceKeys = ["firstName", "preferredLanguage", "timeZone", "responseStyle"];

// Options are environment-specific. They contain no personal text and are never written back.
async function readOptions(client, environment) {
  try {
    const options = await client.queryTables({ kind: "personalization-options" }, environment);
    if (Array.isArray(options?.supervisors)) return options;
  } catch {
    // An unavailable model list must not block editing notes or revoking existing grants.
  }
  return { supervisors: [], unavailable: true };
}

export async function readNotesPage(client, query, environment) {
  const [options, page] = await Promise.all([
    readOptions(client, environment),
    client.queryTables(query, environment),
  ]);
  return { ...page, options };
}

export function notesEditor({ query, page, notesDraft }) {
  if (query.kind !== "notes" || !page) return;
  function field(key) {
    const limit = page.limits[key];
    const value = notesDraft?.[key] ?? page[key] ?? "";
    // HTML maxlength counts UTF-16 units. The database counts Unicode code points.
    const count = Array.from(value).length;
    return { value, count, limit, tooLong: count > limit };
  }
  const notes = field("notes");
  const details = field("details");
  return {
    notes, details, tooLong: notes.tooLong || details.tooLong,
    preferences: notesDraft?.preferences ?? page.preferences ?? {},
    sharedWith: notesDraft?.sharedWith ?? page.sharedWith ?? [],
    originalSharing: page.sharedWith ?? [],
    supervisors: page.options?.supervisors ?? [],
    optionsUnavailable: Boolean(page.options?.unavailable),
    serverTimeZone: page.options?.serverTimeZone,
  };
}

function withChange({ page, notesDraft }, field, value, unchanged) {
  const draft = { expectedRevision: page.revision, ...notesDraft };
  if (unchanged) delete draft[field];
  else draft[field] = value;
  return Object.keys(draft).length > 1 ? draft : null;
}

export function noteTextDraft(state, field, value) {
  if (field !== "notes" && field !== "details") return state.notesDraft;
  return withChange(state, field, value, value === (state.page[field] ?? ""));
}

export function preferenceDraft(state, key, value) {
  if (!preferenceKeys.includes(key)) return state.notesDraft;
  const original = state.page.preferences ?? {};
  const updated = { ...(state.notesDraft?.preferences ?? original) };
  if (value) updated[key] = value;
  else delete updated[key];
  const unchanged = preferenceKeys.every(field => original[field] === updated[field]);
  return withChange(state, "preferences", updated, unchanged);
}

function canShareWithProfile(page, id) {
  if (page.sharedWith?.includes(id)) return true;
  return page.options?.supervisors?.some(profile => profile.id === id);
}

export function sharingDraft(state, id, share) {
  if (share && !canShareWithProfile(state.page, id)) return state.notesDraft;
  const original = state.page.sharedWith ?? [];
  const updated = new Set(state.notesDraft?.sharedWith ?? original);
  if (share) updated.add(id);
  else updated.delete(id);
  const unchanged = updated.size === original.length && original.every(profile => updated.has(profile));
  return withChange(state, "sharedWith", [...updated], unchanged);
}

export function preferencesOnlyDraft({ notesDraft }) {
  if (!notesDraft?.preferences) return null;
  const { expectedRevision, preferences } = notesDraft;
  return { expectedRevision, preferences };
}

export function noteChange(draft) {
  const change = { kind: "notes", ...draft };
  if (!draft.preferences?.firstName) return change;
  const firstName = draft.preferences.firstName.trim();
  change.preferences = { ...draft.preferences, firstName };
  if (!firstName) delete change.preferences.firstName;
  return change;
}
