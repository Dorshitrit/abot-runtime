const paths = {
  search: "M17 17l4 4M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0",
  plus: "M5 12h14M12 5v14",
  back: "M19 12H5m7-7-7 7 7 7",
  check: "m5 12 4 4L19 6",
  down: "m6 9 6 6 6-6",
  chat: "M7 20a9 9 0 1 0-3-3l-1 4z",
  edit: "m15 5 4 4M4 16 17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1z",
  play: "M6 4v16l13-8z",
  pause: "M8 5v14m8-14v14",
  resume: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M10 8v8l6-4z",
  cancelled: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M6 6l12 12",
  history: "M3 5v5h5M3 10a9 9 0 1 1 2 8m7-11v5l3 2",
  globe: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3q-7 9 0 18 7-9 0-18",
  "arrow-up-right": "M6 18 18 6M6 6h12v12",
};

export function scheduleIcon(name) {
  return `<svg class="schedule-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"></path></svg>`;
}
