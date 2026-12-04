const memory = new Map();
const keyFor = parts => "abot.spaces." + JSON.stringify(parts);

export function readSpaceDraft(...parts) {
  const key = keyFor(parts);
  if (memory.has(key)) return memory.get(key);
  try { return JSON.parse(sessionStorage.getItem(key) || "null"); }
  catch { return null; }
}

export function writeSpaceDraft(value, ...parts) {
  const key = keyFor(parts);
  if (value === null) memory.delete(key);
  else memory.set(key, value);
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch { /* A draft stays in this workspace tab if browser storage is unavailable. */ }
}

export function spaceRequestId(text, ...path) {
  const previous = readSpaceDraft(...path);
  if (previous?.text === text && previous.requestId) return previous.requestId;
  const requestId = crypto.randomUUID();
  writeSpaceDraft({ text, requestId }, ...path);
  return requestId;
}
