# Deck

A presentation of Triple SDK for colleagues.

```sh
pnpm presentation:dev     # from the repo root: the deck with live reload, http://localhost:5173
pnpm presentation:build   # writes presentation/dist/index.html, one file you can open from disk
```

Keys: → / Space next step · ← back · Home / End · `n` speaker notes · `f` fullscreen.
The address keeps your place (`#slide-7`).

## How a deck is made

`deck/` is the deck. `src/` is only the runner that shows it.

- `deck/deck.json`: the title, the slide order (`order`, file names without `.html`), and the fonts.
- `deck/slides/<id>.html`: one `<section>` per slide, 1920×1080. The last child is an `<aside>` with the speaker notes; it is never shown on the slide.
- `deck/deck.css`: the look, shared by every slide: colour tokens, type (`h1`, `h2`, `h3`, `.eyebrow`), `.code`, `.table`. Add components here, not inline styles repeated across slides.

A slide is centered vertically. A dark slide is `<section class="dark">`.

## Steps

A slide can change on each click. Its clicks are numbered 1, 2, 3…; before the first click it is at step 0. Two attributes drive it:

| attribute | effect |
| --- | --- |
| `data-on="2 3"` | the element has class `on` at steps 2 and 3 |
| `data-from="2"` | the element is hidden until step 2, then has class `shown` and stays |

While anything is `on` (outside an element with class `caption`), the slide has class `lit`, and every other element that has a `data-on` dims. The runner counts a slide's clicks from the highest number used, and draws progress dots on slides with clicks.

A click should explain something: a value turning into another, a lookup finding its rows, a state changing. Highlighting text that is already on screen does not explain anything.

Code lines light up one at a time when each line is its own `<span class="ln">`:

```html
<div class="code"><span class="ln">const a = 1;</span><span class="ln" data-on="1">const b = 2;</span></div>
```

`.code` keeps whitespace inside each line, so indentation is written as spaces; whitespace between the `.ln` lines in the HTML is ignored, so each line can sit on its own line in the file.

Two helpers in `deck.css` for values that change in place:

- `.swap` holds several `<span class="si" data-on="…">` in one spot; only the one whose step it is shows. Use it for a value that changes, such as a timestamp the server replaces. An `.si` being on does not dim the rest of the slide.
- `.only` with `data-on` is shown only at those steps and takes no space otherwise. Arrows between boxes: `<x-connector x1 y1 x2 y2 route="hv" head="none">` inside a positioned container; it takes `data-on` and `data-from` too.
