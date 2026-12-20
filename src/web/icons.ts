// Local, decorative icons. The native button carries the accessible name and tooltip.
const paths = {
  fork: "M6 7.5v9m12-9a7 7 0 0 1-7 7H6M8.5 5a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Zm12 0a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Zm-12 14a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z",
  edit: "m13.5 6.5 4 4M4 20l1-5L16 4a2.8 2.8 0 0 1 4 4L9 19l-5 1Z",
  copy: "M8 16H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v3m-6 0h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1h1Z",
  save: "M4 4h13l3 3v13H4ZM8 4v6h8V4M8 20v-6h8v6M13 4v3",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 3v6m4-6v6",
  up: "M12 20V4m-6 6 6-6 6 6",
  down: "M12 4v16m-6-6 6 6 6-6",
  play: "M6 3v18l15-9Z",
  stop: "M5 5h14v14H5Z",
  attach: "m20.5 11.5-8.8 8.8a5 5 0 0 1-7.1-7.1l9.4-9.4a3.5 3.5 0 0 1 5 5l-9.3 9.3a2 2 0 0 1-2.8-2.8l8.7-8.7",
  expand: "M14 4h6v6m0-6-6 6M4 14v6h6m-6 0 6-6",
  collapse: "M20 4l-6 6m0-6v6h6M4 20l6-6m-6 0h6v6",
};

export function drawButtonIcon(button: HTMLButtonElement, icon: keyof typeof paths, label: string): void {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const filled = icon === "play" || icon === "stop";
  svg.setAttribute("fill", filled ? "currentColor" : "none");
  svg.setAttribute("stroke", filled ? "none" : "currentColor");
  svg.setAttribute("data-button-icon", "");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("stroke-linecap", "round");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[icon]);
  svg.append(path);
  button.classList.add("icon-button");
  button.setAttribute("aria-label", label);
  button.title = label;
  const previous = button.querySelector(":scope > svg[data-button-icon]");
  if (previous) previous.replaceWith(svg);
  else button.append(svg);
}
