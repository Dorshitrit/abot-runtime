const paths = {
  workflow: "M3 3h6v6H3zM15 15h6v6h-6zM6 9v6q0 3 3 3h6M9 6h6q3 0 3 3v6",
  chat: "M4 4h16v13H9l-5 4zM8 9h8m-8 4h5",
  spaces: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2zM3 9h18M15 9v11",
  invite: "M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M3 20v-2a6 6 0 0 1 12 0v2m3-13v6m-3-3h6",
  stop: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 9h6v6H9z",
  send: "M12 20V4m-7 7 7-7 7 7",
  copy: "M9 9h12v12H9zM5 15H3V3h12v2",
  agent: "M12 4v3m-2-3h4M4 7h16v13H4zM2 12v3m20-3v3M9 12v2m6-2v2",
  tool: "M14 7l5-5a6 6 0 0 1-7 8L5 18a2 2 0 1 0 3 3l8-8a6 6 0 0 0 6-8l-5 5z",
  folder: "M3 5h7l2 3h9v11H3zM3 10h18",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  report: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h4",
  minus: "M5 12h14",
  expand: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  close: "M6 6l12 12M18 6 6 18",
  up: "m6 15 6-6 6 6",
  refresh: "M20 4v6h-6M4 20v-6h6M5 9a8 8 0 0 1 14-2l1 3M19 15a8 8 0 0 1-14 2l-1-3",
  search: "M17 17l4 4M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0",
  plus: "M5 12h14M12 5v14",
  back: "M19 12H5m7-7-7 7 7 7",
  down: "m6 9 6 6 6-6",
  open: "M6 18 18 6M6 6h12v12",
  check: "m5 12 4 4L19 6",
  archive: "M4 9h16v11H4zM3 4h18v5H3zM10 13h4",
  restore: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
  envelope: "M3 5h18v14H3zM3 6l9 7 9-7",
  read: "m3 9 9-6 9 6v11H3zM3 9l9 6 9-6",
};

export function workspaceIcon(name) {
  return `<svg class="workspace-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"></path></svg>`;
}
