function formatter(timeZone) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
  } catch {
    throw new Error("Enter a valid schedule time zone, such as Asia/Jerusalem.");
  }
}

function wallTime(format, instant) {
  const parts = Object.fromEntries(format.formatToParts(instant).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function scheduleDateTime(instant, timeZone) {
  const timestamp = Date.parse(instant);
  if (!Number.isFinite(timestamp)) return "";
  return wallTime(formatter(timeZone), timestamp);
}

// datetime-local carries no offset. Match the scheduler's calendar rule by
// checking both sides of transitions and choosing the first repeated minute.
export function scheduleInstant(value, timeZone) {
  const wanted = Date.parse(value + "Z");
  if (!Number.isFinite(wanted) || new Date(wanted).toISOString().slice(0, 16) !== value)
    throw new Error("Choose a valid exact date and time.");
  const format = formatter(timeZone);
  const offsets = new Set();
  for (let hours = -36; hours <= 36; hours += 6) {
    const probe = wanted + hours * 3_600_000;
    offsets.add(Date.parse(wallTime(format, probe) + "Z") - probe);
  }
  const matches = [...offsets].map(offset => wanted - offset)
    .filter(instant => wallTime(format, instant) === value);
  if (!matches.length) throw new Error("This local time does not exist in the selected time zone. Choose another time.");
  return new Date(Math.min(...matches)).toISOString();
}
