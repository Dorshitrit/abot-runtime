// The local UI only needs these fields. Never fetch the journal to render Home.
export async function readPersonalPreferences(client, environment) {
  if (!environment || !client.supportsTables?.()) return {};
  try {
    const { preferences } = await client.queryTables({ kind: "preferences" }, environment);
    return preferences ?? {};
  } catch {
    // An unavailable store must not block Home or creating a schedule.
    return {};
  }
}

export function scheduleDefaults(initialValues, preferredZone) {
  if (!preferredZone || initialValues?.timeZone) return initialValues;
  return { ...initialValues, timeZone: preferredZone };
}
