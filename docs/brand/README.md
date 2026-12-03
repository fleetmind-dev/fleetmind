# Fleetmind brand

The logo, its motion, the typeface and the colour palette for Fleetmind and its website. Open `preview.html` to see everything on light and dark side by side: the logo at every size, its icons, the seven moves, the typeface, the palette with measured contrast, and the logo applied to the app shell, a sign-in card and a website hero.

    python3 -m http.server --directory docs/brand

## Files

| File | What it is |
| --- | --- |
| `logos/symbol-{light,dark}.svg` | The symbol alone, 256 grid. `light` is for light backgrounds, `dark` for dark ones. |
| `logos/symbol-mono.svg` | The symbol in one colour. It takes the text colour (`currentColor`), for use as a UI icon. |
| `logos/symbol-small-{light,dark,mono}.svg` | The small-size cut, for 24 px and below: the same drawing with a wider gap before the mind. |
| `logos/horizontal-{light,dark}.svg` | Symbol plus wordmark, side by side. |
| `logos/wordmark-{light,dark}.svg` | The wordmark alone. Here the dot of the i is the mind. |
| `logos/app-icon-{solid,light,dark}.svg` | 1024 px rounded-square app icon. `solid` is the brand teal with the whole mark in white; `light` and `dark` are a white and a near-black tile with the mark in colour. |
| `logos/app-icon-maskable-{solid,light,dark}.svg` | The same icons as full-bleed squares, for platforms that cut their own mask (an installed web app). The symbol stays inside the safe circle. |
| `logos/favicon.svg` | The favicon: the bare small-size cut. Its ink follows the colour scheme of the browser. |
| `logos/earlier/` | Directions A to F from the earlier rounds. Kept for the record; not options. |
| `palette.css` | CSS custom properties: primitives and semantic tokens, light and dark via `light-dark()`, the radii and the rule for nested corners. |
| `tokens.json` | The same values as JSON, for other tools. |
| `motion.css` | The seven moves of the logo, as classes on the inline symbol. |
| `preview.html`, `preview-data.js` | Everything above, rendered. The data file is generated, so the page draws and measures what `build.py` defines. |
| `build.py` | Generates the logos, `palette.css`, `tokens.json` and `preview-data.js`, and fails on any check below its target. |
| `fonts/` | Geologica (SIL Open Font License), used for the wordmark, the preview and the interface. |

Do not edit the generated files by hand. Edit `build.py` and run:

    pip install fonttools brotli
    python3 docs/brand/build.py

`motion.css`, `preview.html` and this file are written by hand.

## The logo

The mind ahead of the fleet. A chevron, drawn in ink, is the fleet; one lane ahead of its tip sits a circle in the brand teal, and that is the mind. The fleet follows one point.

- It is two shapes, so it holds at 16 px: at that size the chevron is 3 px thick and the mind 4 px across.
- It moves on its own terms. The mind leads and the chevron follows, which gives loading, thinking and sending a motion that comes from the mark (see Motion).
- It sits close to the prompt of a command line, a chevron and a cursor. That is on purpose: Fleetmind is driven from a chat and a terminal. It also means the shape alone is not unique. The teal mind and the wordmark carry the identification, so do not use the chevron without the circle.

The wordmark is `fleetmind` in lowercase, Geologica at weight 640, tracking −1.5 %, converted to outlines, with the dot of the i redrawn as a true circle. Always use the files; do not retype the name in a font.

### How the symbol is drawn

- A 256 grid. The chevron is one stroke 48 units thick with round ends, turned through a right angle. The mind is a circle 72 units across, 26 units (one lane) ahead of the tip. The file is one path and one circle, with no strokes, masks or filters.
- Small-size cut: the lane opens to 34 units and the mind is 68 units across, so the gap survives at 16 px (2.1 px instead of 1.6 px).
- The parts carry the classes `fm-ink`, `fm-dot` and `fm-word`. In a file used as an image they do nothing; pasted inline they are what `motion.css` moves.

## Logo usage

- **Which file where:** the symbol alone for icons and avatars; the wordmark alone in a header or a footer; the horizontal lockup where the brand is introduced, such as a README header, the app header, a sign-in card or a social card.
- **One accent per composition:** in the symbol when it is there, in the dot of the i when the wordmark stands alone. In a lockup the dot of the i stays ink.
- **Clear space:** at least the diameter of the mind on every side.
- **Minimum size:** symbol 16 px; horizontal lockup and wordmark 20 px tall. At 24 px and below use the small-size cut.
- **On light backgrounds:** ink `#09120e`, mind `#0f9d8a` (the brand teal).
- **On dark backgrounds:** ink `#ecf2ef`, mind `#6cb8a9`. The teal is lighter and calmer on dark on purpose, so the mind carries a similar weight on both.
- **Where the logo in colour may sit:** on the page background (`bg`) and on cards (`raised`), in either theme. The brand teal measures 3.4:1 on white and 3.1:1 on the light page background, and drops under 3:1 on the three greyer light surfaces (`bg-subtle`, `surface`, `surface-2`). On those, and on photos or colour, use the one-colour symbol.
- **One colour:** use `symbol-mono.svg`. Everything, the mind included, takes the one colour. This is the version for a filled tile, such as white on the accent or the background colour on ink.
- **App icon:** the solid tile, brand teal with the mark in white, is the icon on a home screen and in a store. The light and the dark tile are for places where the teal tile would clash with what is around it. For an installed web app use the maskable file: its symbol takes 56 % of the square, which keeps every corner of it inside the safe circle (80 % of the width) that platforms guarantee.
- **Favicon:** link `favicon.svg`. It is the bare symbol, dark ink on a light browser and light ink on a dark one. For a browser that does not take an SVG favicon, export the app icon as a PNG.
- **In the interface:** the master's avatar is a circle on the accent; a machine's avatar is a rounded square. Do not give a machine a round avatar.
- **Corners:** an icon tile inside a rounded container has a concentric radius, inner = outer − inset: the container's radius minus the gap between the two, so both corners share one centre. A tile that sits flush with the edge takes the container's radius. A tile in a row with a radius of 18 px and a padding of 6 px is rounded by 12 px. In CSS the container sets `--fm-nest-radius` and `--fm-nest-inset`, and the tile uses `border-radius: var(--fm-radius-inner)`. Once the gap is as wide as the container's radius the formula gives 0 and the two corners no longer relate; from there the tile keeps a radius from the scale. A circle has no corner to align and is outside the rule.
- **Don't:** recolour the mind, give the ink a second colour, rotate or stretch the mark, use the chevron without the circle, add shadows, gradients or outlines, or put the logo in colour on busy photos.

## Motion

Seven moves, all made of the two parts of the mark: the mind leads, the chevron follows. They are classes in `motion.css`. Load `palette.css` first, paste the symbol inline, and add `fm-mark` and one move:

```html
<svg class="fm-mark fm-loading" viewBox="0 0 256 256" role="img" aria-label="Loading">
  <path class="fm-ink" d="M90.06 128L23.03 195.03A24 24 0 1 0 56.97 228.97L140.97 144.97A24 24 0 0 0 140.97 111.03L56.97 27.03A24 24 0 1 0 23.03 60.97L90.06 128Z"/>
  <circle class="fm-dot" cx="210" cy="128" r="36"/>
</svg>
```

Inline, the mark takes its colours from the tokens, so it follows the theme. Add `fm-mark--mono` and it takes the text colour of its parent instead, as on an accent fill.

| Move | Class | Where to use it |
| --- | --- | --- |
| Intro | `fm-intro` | The splash screen and video openers. The chevron slides in, the mind overtakes it and settles, the name follows. Use it on the horizontal lockup pasted inline (the contents of `logos/horizontal-light.svg`). It plays once, 1.7 s, and rests as the static logo. |
| Loading | `fm-loading` | The app or a page while it loads. The mind pulses and the chevron follows it. |
| Thinking | `fm-thinking` | The master while it thinks in the chat. The mind circles the chevron. |
| Fleet | `fm-fleet` | Tasks running on several machines. Three chevrons follow the mind, the rear one first. Markup below. |
| Hover | `fm-hover` | The logo as a link. The mind moves ahead and the chevron goes after it. Put the class on the link or button that holds the mark, so keyboard focus triggers it too; `is-on` does the same from a script. |
| Cursor | `fm-cursor` | The command line and the chat field. The mind blinks like a terminal cursor. |
| Send | `fm-send` | The send button. Put the class on the button; its mark nudges forward on hover and on keyboard focus. |

The fleet takes a wider box and three chevrons:

```html
<svg class="fm-mark fm-fleet" viewBox="-120 0 376 256" role="img" aria-label="Working on three machines">
  <g transform="translate(-110 0)" opacity="0.25"><path class="fm-ink" d="…"/></g>
  <g transform="translate(-55 0)" opacity="0.55"><path class="fm-ink" d="…"/></g>
  <g><path class="fm-ink" d="…"/></g>
  <circle class="fm-dot" cx="210" cy="128" r="36"/>
</svg>
```

The send button is an accent fill with the mark in the colour of its label:

```html
<button class="fm-send" type="button">
  <svg class="fm-mark fm-mark--mono" viewBox="0 0 256 256" aria-hidden="true">…</svg>
  Send to the master
</button>
```

Rules:

- **Motion says something.** Loading, thinking and fleet run only while that state lasts. The intro plays once. Nothing loops for decoration.
- **One moving mark per view.**
- **Give the state a name.** A mark that stands for a state carries `role="img"` and an `aria-label`, or sits next to visible text and is `aria-hidden`. Motion is never the only sign that something is happening.
- **Room to move.** Distances are in units of the 256 grid, so every move scales with the mark. Hover and thinking leave the box, by up to 26 units; the clear space the logo already asks for covers it. The inline mark is set to `overflow: visible`, so do not clip its parent.
- **Reduced motion.** With `prefers-reduced-motion: reduce` nothing travels. Loading and thinking still have to show that something is going on, so there the mind fades in place; the intro, the fleet, hover, the cursor and send rest as the static logo.

## Typeface

Geologica, for the wordmark, headlines and interface text. It was chosen to be nothing like the neutral Swiss sans-serifs most products in this field use: it is wide and round, with a large x-height (0.48 em) and flat, sturdy terminals that sit well beside the symbol.

- One family, one file: `fonts/geologica-latin-wght-normal.woff2` (variable weight 100 to 900, Latin, 25 KB).
- Weights: 400 for text, 600 for labels and buttons, 650 for headings, 640 for the wordmark. Nothing lighter than 400 below 18 px.
- Sizes are in `rem`, line heights are unitless: 1.5 for text, 1.2 to 1.3 for headings, 1.05 to 1.1 for display sizes.
- Letter-spacing: −0.02 em on headings of 24 px and more, 0 on text.
- Numbers that change or line up (counters, percentages, times, table columns) use `font-variant-numeric: tabular-nums`.
- Codes, commands, hostnames in a command and anything a person may have to retype are set in the system monospace (`--fm-mono`), where `I`, `l`, `1`, `O` and `0` cannot be confused.
- Text fields are 16 px, so a phone does not zoom the page when one takes focus.

## Palette

Components use only the semantic tokens (`--fm-bg`, `--fm-text`, `--fm-accent`…). The primitives (`--fm-gray-*`, `--fm-teal-*`…) exist to define semantic tokens; each semantic token points at one primitive per theme.

The brand colour is the teal `#0f9d8a` (`teal-500`). It is the mind of the logo and the tile of the app icon. White text on it measures 3.4:1, short of the 4.5:1 that text needs, so it is not used under text:

| Step | Value | Job |
| --- | --- | --- |
| `teal-50` / `teal-200` | `#cff9ef` / `#9de5d6` | Tinted callouts on light, and their outline |
| `teal-300` | `#8dd5c6` | Links, accented text and the focus ring on dark |
| `teal-400` | `#6cb8a9` | The mind of the logo on dark |
| `teal-500` | `#0f9d8a` | The brand colour: the mind of the logo on light, the app-icon tile |
| `teal-600` | `#0f8373` | The fill under white text, in both themes (4.65:1) |
| `teal-700` | `#117062` | Hover on that fill |
| `teal-800` | `#11594e` | Links, accented text and the focus ring on light (6.0:1 or better on every background) |
| `teal-950` | `#04332c` | Tinted callouts on dark |

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `bg` | `#f1f6f3` | `#0e1411` | Page background |
| `bg-subtle` | `#e8efeb` | `#070d0a` | Rails, sidebars, wells |
| `surface` | `#e1e8e5` | `#1a231f` | Bubbles, hovered rows |
| `surface-2` | `#d6dfda` | `#222b26` | Default buttons, pressed and selected rows, meter tracks |
| `raised` | `#ffffff` | `#141b18` | Cards, menus, dialogs, text fields |
| `border` | `#ced7d3` | `#2e3833` | Dividers and card outlines |
| `border-strong` | `#69766f` | same | Outlines that must be seen: text fields, selects, the off switch |
| `text` / `text-2` | `#09120e` / `#515f58` | `#ecf2ef` / `#b3beb8` | Body and secondary text |
| `accent` | `#0f8373` | same | Fills that speak for the mind: your own messages, the send button, the master's avatar |
| `accent-hover` | `#117062` | same | Hover on an accent fill; the chip behind inline code inside an accent fill |
| `on-accent` | `#ffffff` | same | Text and icons on `accent`, `accent-hover`, `info-solid`, `danger-solid` and `neutral-solid` |
| `accent-text` | `#11594e` | `#8dd5c6` | Links and accented text |
| `accent-subtle` / `accent-border` | `#cff9ef` / `#9de5d6` | `#04332c` / `#11594e` | Tinted callouts and selections, and their outline |
| `focus` | `#11594e` | `#8dd5c6` | Focus ring |
| `success` / `warning` / `danger` / `info` | `#0a571b` / `#6d4900` / `#99151b` / `#11594e` | `#56da69` / `#efb14e` / `#fca59c` / `#8dd5c6` | Status text and icons, also on a tint of themselves (status pills) |
| `success-solid` / `warning-solid` | `#218534` / `#9b6900` | `#39ad4b` / `#efb14e` | Status dots, meter fills, the on switch |
| `on-success-solid` / `on-warning-solid` | `#ffffff` / `#ffffff` | `#09120e` / `#1e1100` | Text, icons and the knob of the switch on those two fills |
| `danger-solid` / `info-solid` | `#d73334` / `#0f8373` | same | Status dots and fills; the unread count |
| `neutral-solid` | `#69766f` | same | Neutral avatar and badge fill |
| `logo-ink` / `logo-accent` | `#09120e` / `#0f9d8a` | `#ecf2ef` / `#6cb8a9` | The logo colours |
| `chart-1…6` | teal, magenta, orange, blue, olive, violet | lighter or darker steps | Categorical series, in this order |

Rules:

- One accent. Teal is the mind: the master, your side of the chat, links and focus. It does not decorate.
- The brand teal `#0f9d8a` belongs to the logo and the app icon. In the interface, a fill is `accent` and text is `accent-text`; never set text on the brand teal or in it.
- Primary buttons are ink, as in the app: `text` as the fill and `bg` as the label. Default buttons use `surface-2`. The accent fill is for the send button and the other places that speak for the mind.
- `info` shares the accent hue on purpose. The app shows "running" and "unread" in the brand colour, so there is no fifth hue.
- Never carry meaning in colour alone: pair a status colour with an icon or a word. A meter that is running high says so in words beside the bar. This matters most for success next to the accent: green and teal are neighbours, and with tritan vision they cannot be told apart by colour on light.
- A status pill is the status text on a 14 % tint of itself (16 % for `warning`), over any background.
- A dot, a meter fill or a switch that stands on its own is drawn in a `*-solid` token. Every solid clears 3:1 on every background in both themes, which is why `warning-solid` is a dark amber on light and a bright one on dark, and `success-solid` a deep green on light and a lighter one on dark.
- A text field, a select and the off state of a switch are outlined in `border-strong`. A filled shape that differs from its card by a shade is not enough to show where to type.
- Text on solids: `on-accent` on `accent`, `accent-hover`, `info-solid`, `danger-solid` and `neutral-solid`; `on-success-solid` on `success-solid`; `on-warning-solid` on `warning-solid`.
- Inline code inside an accent fill sits on `accent-hover`, a darker chip, never a lighter one.
- A tinted callout (`accent-subtle`) always carries its outline (`accent-border`). The neutrals are green-grey themselves, so the tint alone is quiet next to them.
- A disabled item is greyed, but the reason it is disabled is information: set the reason in `text-2` at full strength.
- Charts: use the colours in order and label the series; past six series, group the rest as "Other". Do not reuse a status colour for a series.
- Radii: `--fm-radius-sm` 8 px, `-md` 12 px, `-lg` 18 px. `-pill` is for buttons and badges only; headers, search fields and the composer use `-md` or `-lg`. A tile nested in a rounded container uses `--fm-radius-inner` (see Corners under Logo usage).

### How the colours were chosen

- **Accent.** Teal `#0f9d8a`, OKLCH hue 180°, chosen by the project owner after a round in magenta. It sits 34° from the success green, 76° from the nearest blue and 104° from amber. It is not a free hue: some products in this field use sea greens between 163° and 182°, and in a reference library of 295 developer-tool logos green or cyan is the main colour of 27 (blue of 57). What sets the identity apart is the mark, the typeface and the green-grey neutrals more than the hue.
- **Accent ramp.** One hue from end to end, chroma highest at the brand colour. The fill (`teal-600`) is the lightest step that carries white text at 4.5:1 and still stands at 3:1 on the darkest dark surface, so one value serves both themes. The dark theme uses lighter, calmer steps (`teal-300`, `teal-400`) instead of the light ones reversed.
- **Success.** The green moved from hue 152° to 146°, toward yellow-green, and gained chroma, which takes the fill from 7.4 to 8.7 away from the accent fill (OKLab distance × 100, full vision). A larger turn was measured and rejected: it makes the green harder to tell from amber with red-green colour blindness. On dark the fill is also lighter than the accent fill, which is the difference tritan vision keeps.
- **Neutrals.** Greys tinted toward pine green (hue 165°, chroma 0.006 at the light end to 0.016 at the dark end), unchanged from the magenta round. They now sit 15° from the accent, in its family, where they used to be its complement. Nothing clashes; the cost is that an accent tint stands out less against them, hence the outline on callouts.
- **Ramps.** Every ramp holds one hue from end to end. Values were computed in OKLCH and reduced in chroma, not shifted in hue, where sRGB could not show them.
- **Dark is not light reversed.** Dark surfaces are spaced wider (OKLCH lightness 0.15, 0.18, 0.21, 0.25, 0.28), status and accent text are lightened until they read as strongly as in light, and the logo's mind is a lighter step.

### Adopting the tokens in the web UI mockups

`docs/mockups/style.css` has its own values and names. The palette here replaces all of them; rename one for one:

| Mockup variable | Token |
| --- | --- |
| `--bg`, `--rail`, `--surface`, `--surface-2`, `--raised` | `--fm-bg`, `--fm-bg-subtle`, `--fm-surface`, `--fm-surface-2`, `--fm-raised` |
| `--line` | `--fm-border`; add `--fm-border-strong` on text fields, selects and the off switch |
| `--text`, `--text-2` | `--fm-text`, `--fm-text-2` |
| `--accent`, `--on-accent`, `--link`, `--focus` | `--fm-accent`, `--fm-on-accent`, `--fm-accent-text`, `--fm-focus` |
| `--unread` | `--fm-info-solid` (one accent instead of two blues) |
| `--ok`, `--warn`, `--bad` | `--fm-success`, `--fm-warning`, `--fm-danger` |
| `--ok-solid`, `--warn-solid`, `--bad-solid` | `--fm-success-solid`, `--fm-warning-solid`, `--fm-danger-solid`; the knob of the on switch takes `--fm-on-success-solid` |
| `--font` | `--fm-font`, with `fonts/geologica-latin-wght-normal.woff2` |

## Checks

`build.py` stops if any of these fail, and `preview.html` measures the same pairs live in the browser.

- **Text contrast (WCAG AA, 4.5:1):** every text token on `bg`, `bg-subtle`, `surface`, `surface-2` and `raised`; status text on its own tint over each of those five; text on `accent-subtle`; text on every solid fill; the label of the primary button.
- **Graphics contrast (3:1):** the focus ring, every solid fill, the control outline and the chart colours, each on all five backgrounds; the logo's ink and mind on the two backgrounds the logo in colour is allowed on; the mark on each app-icon tile.
- All 290 pairs pass, 145 per theme. The lowest text pair is white on `accent` at 4.65:1; the lowest graphic is `danger-solid` on the dark `surface-2` at 3.06:1. On the app-icon tiles the lowest is 3.38:1, white on the brand teal.
- **Small text, by perception (APCA Lc 60):** WCAG 2 overstates light text on dark backgrounds, so secondary, link and status text are also measured with APCA on all five backgrounds. The weakest pair is Lc 63 in light and Lc 62 in dark.
- **Ramp order and use:** every ramp runs light to dark without a step out of place, and every primitive is used by a token.
- **Chart colours:** every pair of the six, not only neighbours, is compared as an OKLab distance for full colour vision and for protan, deutan and tritan vision (Machado et al. 2009). The minimum is 8. The palette measures 12.8, 11.3, 11.7 and 8.8 on light, and 13.5, 11.4, 9.1 and 10.5 on dark. It gets there by changing lightness as well as hue from one series to the next, so two of the light colours are a brown and a deep violet.
- **Success against the accent:** the same distance, between the success fill and the accent fill. The minimum is 8 for full, protan and deutan vision, in both themes. It measures 8.7, 8.6 and 8.2 on light, and 15.6, 15.4 and 15.1 on dark.

Measured and printed, but not enforced:

- **Tritan vision, success against the accent.** 10.6 between the fills on dark and 1.8 on light. A green and a teal differ for tritan vision by lightness alone, and on light every fill that carries white text is held to one lightness by the contrast rules. There the icon and the word tell the two apart.
- **The text pair** (`success` against `accent-text`): 7.3, 7.0, 6.6 and 2.3 on light; 14.0, 11.8, 10.6 and 5.0 on dark. Status text always comes with an icon and a word.
- **Success against the other status colours** is not part of the build. The turn toward yellow-green cost a little there on light for red-green colour blindness: the success fill against the amber fill measures 4.6 protan and 4.8 deutan (5.8 and 6.1 before). On dark it measures 7.1 and 15.4.

## Not done yet

- No trademark search has been done. Run one before registering the mark or launching the website.
- No test with people: not of what the mark is taken for, and not on a real phone or a low-resolution display.
- PNG and ICO exports of the icons, a stacked lockup and a social card.
- A monospace of the brand's own. The system monospace is used for now.
- The web UI mockups still use the placeholder glyph, Inter and their own colour values; swapping them is a change to `docs/mockups`.
