/**
 * A small runner for the deck in ../deck: the same files the Slides artifact
 * holds (deck.json, deck.css, one <section> per slide). It lays each slide out
 * on a 1920×1080 canvas scaled to the window and pages through them.
 *
 *   → / Space / PageDown / click    next step (a fragment, else the next slide)
 *
 * Steps. A slide's clicks are numbered 1, 2, 3…; before the first click it is
 * at step 0. Besides `.fragment`, two attributes take part:
 *   data-on="0 2 3"   the element has class `on` while the step is one of these
 *   data-from="2"     the element has class `shown` from step 2 on
 * While anything is `on`, the slide has class `lit`, so the deck can dim the
 * rest. The slide's `data-step` is the current step, and a slide with steps
 * gets a row of progress dots.
 *   ← / PageUp                      back
 *   Home / End                      first / last slide
 *   n                               speaker notes
 *   f                               fullscreen
 *
 * The URL keeps the place: #slide-7 is the seventh slide.
 */

import "./runner.css";
import deckCss from "../deck/deck.css?raw";
import index from "../deck/deck.json";

type DeckIndex = {
  title: string;
  order: string[];
  faces?: Record<string, { family: string; href?: string }>;
};

const deck = index as DeckIndex;
const files = import.meta.glob("../deck/slides/*.html", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

const WIDTH = 1920;
const HEIGHT = 1080;

// Fonts named by the deck, from Google Fonts.
for (const face of Object.values(deck.faces ?? {})) {
  if (!face.href) continue;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = face.href;
  document.head.append(link);
}
const shared = document.createElement("style");
shared.textContent = deckCss;
document.head.append(shared);
document.title = deck.title;

// Slides in `order`; a file `order` leaves out goes last, as in Slides.
const byId = new Map<string, string>();
for (const [path, html] of Object.entries(files)) {
  byId.set(path.slice(path.lastIndexOf("/") + 1, -".html".length), html);
}
const ids = [...deck.order.filter((id) => byId.has(id)), ...[...byId.keys()].filter((id) => !deck.order.includes(id))];

const stage = document.querySelector<HTMLDivElement>("#stage")!;
const notes = document.querySelector<HTMLDivElement>("#notes")!;
const counter = document.querySelector<HTMLDivElement>("#counter")!;

const slides: HTMLElement[] = ids.map((id) => {
  const holder = document.createElement("div");
  holder.innerHTML = byId.get(id)!.trim();
  const section = holder.querySelector("section");
  if (!section) throw new Error(`slides/${id}.html has no <section>.`);
  section.classList.add("slide");
  stage.append(section);
  return section;
});

// Draw what the Slides runtime draws for its own elements.
for (const section of slides) {
  for (const connector of section.querySelectorAll<HTMLElement>("x-connector")) drawConnector(connector);
  for (const shape of section.querySelectorAll<HTMLElement>("x-shape")) shape.dataset.kind = shape.getAttribute("kind") ?? "rect";
}

let current = 0;
let step = 0;

function fragments(section: HTMLElement): HTMLElement[] {
  const list = [...section.querySelectorAll<HTMLElement>(".fragment")];
  // Fragments with the same data-fragment-index share a click; the rest go in document order.
  return list.sort((a, b) => Number(a.dataset.fragmentIndex ?? 0) - Number(b.dataset.fragmentIndex ?? 0));
}

function steps(section: HTMLElement): number {
  const fragmentSteps = new Set(fragments(section).map((fragment, index) => fragment.dataset.fragmentIndex ?? `i${index}`)).size;
  let most = 0;
  for (const element of section.querySelectorAll<Element>("[data-on], [data-from]")) {
    for (const token of `${element.getAttribute("data-on") ?? ""} ${element.getAttribute("data-from") ?? ""}`.split(/\s+/)) {
      if (token) most = Math.max(most, Number(token));
    }
  }
  return Math.max(fragmentSteps, most);
}

/** Light what this step names, show what has appeared, and draw the progress dots. */
function stepState(section: HTMLElement): void {
  let anyOn = false;
  for (const element of section.querySelectorAll<Element>("[data-on]")) {
    const on = (element.getAttribute("data-on") ?? "").split(/\s+/).includes(String(step));
    element.classList.toggle("on", on);
    // A caption line or a swap panel being shown is not a reason to dim the rest.
    if (on && !element.closest(".caption") && !element.classList.contains("si")) anyOn = true;
  }
  for (const element of section.querySelectorAll<Element>("[data-from]")) {
    element.classList.toggle("shown", step >= Number(element.getAttribute("data-from")));
  }
  section.classList.toggle("lit", anyOn);
  section.dataset.step = String(step);
  const total = steps(section);
  let dots = section.querySelector<HTMLElement>(":scope > .progress");
  if (total > 0 && !dots) {
    dots = document.createElement("div");
    dots.className = "progress";
    section.append(dots);
  }
  if (dots) {
    dots.innerHTML = Array.from({ length: total }, (_, index) => `<span class="${index < step ? "done" : ""}"></span>`).join("");
  }
}

function render(): void {
  slides.forEach((section, index) => section.classList.toggle("present", index === current));
  const section = slides[current]!;
  const keys = [...new Set(fragments(section).map((fragment, index) => fragment.dataset.fragmentIndex ?? `i${index}`))];
  fragments(section).forEach((fragment, index) => {
    const position = keys.indexOf(fragment.dataset.fragmentIndex ?? `i${index}`);
    fragment.classList.toggle("visible", position < step);
    fragment.classList.toggle("current-fragment", position === step - 1);
  });
  stepState(section);
  notes.textContent = section.querySelector("aside")?.textContent?.trim() ?? "";
  counter.textContent = `${current + 1} / ${slides.length}`;
  history.replaceState(null, "", `#slide-${current + 1}`);
}

function go(slide: number, atStep = 0): void {
  current = Math.max(0, Math.min(slides.length - 1, slide));
  step = atStep;
  render();
}

function next(): void {
  if (step < steps(slides[current]!)) {
    step++;
    render();
  } else if (current < slides.length - 1) go(current + 1);
}

function previous(): void {
  if (step > 0) {
    step--;
    render();
  } else if (current > 0) go(current - 1, steps(slides[current - 1]!));
}

function fit(): void {
  const scale = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT);
  stage.style.transform = `translate(-50%, -50%) scale(${scale})`;
}

window.addEventListener("resize", fit);
window.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
    case " ":
    case "PageDown":
      event.preventDefault();
      next();
      break;
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
      event.preventDefault();
      previous();
      break;
    case "Home":
      go(0);
      break;
    case "End":
      go(slides.length - 1);
      break;
    case "n":
      document.body.classList.toggle("show-notes");
      break;
    case "f":
      if (document.fullscreenElement) void document.exitFullscreen();
      else void document.documentElement.requestFullscreen();
      break;
  }
});
stage.addEventListener("click", () => next());

const start = /^#slide-(\d+)$/.exec(location.hash);
fit();
go(start ? Number(start[1]) - 1 : 0);

/**
 * `<x-connector x1 y1 x2 y2 route? head?>`: a line between two points in the
 * coordinates of the element that holds it, with an arrowhead at the end
 * unless `head="none"`. `route="hv"` goes across then down, `"vh"` down then
 * across. Colour, width and dashes come from its CSS (`color`, `border-*`).
 */
function drawConnector(connector: HTMLElement): void {
  const parent = connector.parentElement!;
  if (getComputedStyle(parent).position === "static") parent.style.position = "relative";
  const [x1, y1, x2, y2] = ["x1", "y1", "x2", "y2"].map((name) => Number(connector.getAttribute(name) ?? 0)) as [
    number,
    number,
    number,
    number,
  ];
  const route = connector.getAttribute("route");
  const points =
    route === "hv"
      ? `M${x1},${y1} H${x2} V${y2}`
      : route === "vh"
        ? `M${x1},${y1} V${y2} H${x2}`
        : `M${x1},${y1} L${x2},${y2}`;
  const style = getComputedStyle(connector);
  const width = Number.parseFloat(style.borderTopWidth) || Number.parseFloat(connector.style.borderWidth) || 3;
  const dashed = (connector.style.borderStyle || style.borderTopStyle) === "dashed";
  const colour = style.color;
  const head = connector.getAttribute("head") !== "none";
  const id = `head-${Math.random().toString(36).slice(2)}`;
  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("class", "connector");
  // An arrow can light up or appear on a step like any other element.
  for (const name of ["data-on", "data-from"]) {
    const value = connector.getAttribute(name);
    if (value !== null) svg.setAttribute(name, value);
  }
  svg.setAttribute("width", "1");
  svg.setAttribute("height", "1");
  svg.innerHTML = `${
    head
      ? `<defs><marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${colour}"/></marker></defs>`
      : ""
  }<path d="${points}" fill="none" stroke="${colour}" stroke-width="${width}"${dashed ? ` stroke-dasharray="${width * 3} ${width * 2}"` : ""}${head ? ` marker-end="url(#${id})"` : ""}/>`;
  connector.replaceWith(svg);
}
