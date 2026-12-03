# Web UI mockups

Static mockups of the Fleetmind web UI (`docs/PLAN.md` 5.16 and 5.18), with generic sample data. The home screen is a chat with the master; a task and a node each open as their own chat; projects divide the chat list. Every screen has a phone layout and light and dark themes, and the empty, loading and error states that matter.

Open `index.html`: it lists every screen with one line on what it is for. No JavaScript and nothing from the network; menus and selectors open with `<details>` and `popover`. Add `#light` or `#dark` to a page address to force a theme. If a browser blocks local files, run `python3 -m http.server` in this folder.

## Editing

The HTML is generated. Edit `src/` and run:

    node docs/mockups/src/build.mjs

`src/lib.mjs` holds the shell, components, icons and sample data; `src/pages/*.mjs` each export their screens. The build checks that every local link lands on a page and that each page has one `h1`.

## The approval rule

No UI is implemented before a maintainer approves the mockup of that screen (PLAN 5.18). A pull request with UI code names the mockup it implements.
