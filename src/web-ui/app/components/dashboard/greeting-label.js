function greetingForHour(hour) {
  if (hour < 5 || hour >= 18) return "Good evening";
  if (hour < 12) return "Good morning";
  return "Good afternoon";
}

export function greetingLabel(hour, firstName) {
  const greeting = greetingForHour(hour);
  const name = firstName?.trim();
  return name ? `${greeting}, ${name}.` : `${greeting}.`;
}
