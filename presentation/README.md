# Deck

The team deck on Triple SDK: what it is, how it works, and why that makes apps
feel instant, optimistic and secure.

```sh
pnpm presentation:dev     # from the repo root: opens the deck with live reload
pnpm presentation:build   # writes presentation/dist/index.html, one file you can open from disk
```

Keys: → / Space next step · ← back · Home / End · `n` speaker notes · `f` fullscreen.
The address keeps your place (`#slide-7`).

`deck/` is the deck itself, in the Slides format: `deck.json` (title, order,
fonts), `deck.css`, and one `<section>` per slide in `slides/`, its speaker
notes in a final `<aside>`. `src/` is only the runner that shows it.
