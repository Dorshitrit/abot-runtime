function text(fields, label, value, maxLength) {
  if (typeof value !== "string" || !value.length) return;
  const bounded =
    value.length <= maxLength ? value : value.slice(0, maxLength - 1) + "…";
  fields.push({ label, value: bounded });
}

function list(fields, label, values, count, maxLength) {
  if (!Array.isArray(values)) return;
  for (const value of values.slice(0, count))
    text(fields, label, value, maxLength);
}

function count(fields, label, value) {
  if (Number.isSafeInteger(value) && value >= 0)
    fields.push({ label, value: String(value) });
}

function urls(fields, targets) {
  const values = targets.slice(0, 3);
  if (values.length > 1) {
    // Show all destinations before long paths. Render URLs only as inert text.
    for (const value of values) {
      if (typeof value !== "string" || value.length > 4096) continue;
      try {
        text(fields, "Host", new URL(value).host, 264);
      } catch {
        // Legacy events can contain only an excerpt of a URL.
      }
    }
  }
  list(fields, "URL", values, 3, 4096);
}

/** Approval cards disclose only declared controls and the URLs bound before dispatch. */
export function webApprovalFields(tool, meta) {
  const fields = [];
  if (tool === "web_open") {
    urls(
      fields,
      Array.isArray(meta.webOpenTargets)
        ? meta.webOpenTargets
        : [meta.displayTarget],
    );
  } else if (tool === "web_fetch") {
    urls(fields, Array.isArray(meta.urls) ? meta.urls : [meta.url]);
    if (meta.urlsTruncated === true || meta.urlTruncated === true) {
      fields.push({
        label: "URL details",
        value: "One or more URLs are truncated.",
      });
    }
  } else if (tool === "web_search") {
    if (Array.isArray(meta.startUrls)) {
      text(fields, "Topic", meta.topic, 400);
      text(
        fields,
        "Scope",
        "Read starting pages and rank links locally. Opening a linked site requires a separate action.",
        120,
      );
      urls(fields, meta.startUrls);
      return fields;
    }
    const queries = meta.terms ?? meta.queries ?? [meta.query];
    list(fields, "Query", queries, 5, 400);
    text(fields, "Language", meta.language, 8);
    text(fields, "Country", meta.country, 3);
    text(fields, "From", meta.from, 10);
    text(fields, "To", meta.to, 10);
    count(fields, "Page", meta.page);
    list(fields, "Include domain", meta.includeDomains, 5, 253);
    list(fields, "Exclude domain", meta.excludeDomains, 5, 253);
  } else if (tool === "web_find") {
    list(fields, "Source", meta.sources, 3, 64);
    text(fields, "Find", meta.text, 256);
    count(fields, "Start line", meta.start);
  } else if (tool === "web_read") {
    text(fields, "Source", meta.source, 64);
    count(fields, "Start line", meta.start);
    count(fields, "End line", meta.end);
    count(fields, "First link", meta.linkStart);
  } else {
    return undefined;
  }
  return fields;
}
