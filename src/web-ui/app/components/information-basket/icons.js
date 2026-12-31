const paths = Object.freeze({
  folder: '<path d="M3 20V5h7l2 3h9v12z"></path>',
  file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8m-8 4h6"></path>',
  remove: '<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"></path>',
});
export function basketIcon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.file}</svg>`;
}
