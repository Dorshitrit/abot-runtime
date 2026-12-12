/** Only checks member identity; JSON.parse remains the syntax/value decoder. */
export function hasDuplicateJsonObjectMembers(body: string): boolean {
  const containers: (Set<string> | undefined)[] = [];
  for (let offset = 0; offset < body.length; offset += 1) {
    const token = body[offset];
    if (token === "{") {
      containers.push(new Set());
      continue;
    }
    if (token === "[") {
      containers.push(undefined);
      continue;
    }
    if (token === "}" || token === "]") {
      containers.pop();
      continue;
    }
    if (token !== '"') continue;
    const start = offset;
    const end = jsonStringEnd(body, start);
    offset = end;
    const members = containers.at(-1);
    if (!isJsonObjectMember(body, end, members)) continue;
    const member: string = JSON.parse(body.slice(start, end + 1));
    if (members.has(member)) return true;
    members.add(member);
  }
  return false;
}

function isJsonObjectMember(
  body: string,
  stringEnd: number,
  members: Set<string> | undefined,
): members is Set<string> {
  if (!members) return false;
  let next = stringEnd + 1;
  while (/[ \t\r\n]/u.test(body[next] ?? "")) next += 1;
  return body[next] === ":";
}

function jsonStringEnd(body: string, start: number): number {
  let offset = start + 1;
  while (offset < body.length) {
    if (body[offset] === "\\") {
      offset += 2;
      continue;
    }
    if (body[offset] === '"') return offset;
    offset += 1;
  }
  throw new SyntaxError("Unterminated JSON string.");
}
