# Design review: brand and web UI

A review of the brand work (`docs/brand` on the `design/brand` branch: three logo directions, the
palette, `preview.html`) and of the approved web UI mockups (`docs/mockups`), on five questions:
is it original next to the alternatives, does the logo mean something and stick, does it read at
16 px, is the palette accessible in light and in dark to the same standard, and does the brand
fit the UI.

**What was reviewed.** `design/brand` at commit `6999bbb` (pull request #29), pushed on
2026-12-01. An earlier, uncommitted draft recommended direction A; the pushed work recommends
direction C, and this review is about the pushed work only. The mockups are the approved set on
`docs/ui-mockups` at `163e86c`, also in `dev`.

## How it was checked

- Every logo file rendered in a browser at 16, 24, 32 and 128 px, on light and dark, as a bare
  symbol and as the favicon tile, and looked at pixel by pixel.
- Each direction placed in the real UI: the 32 px tile at the top of the rail and the master's
  avatar in `docs/mockups/chat.html`, both themes, in one colour and in two.
- `preview.html` rendered at 1440 and 390 px, and its text measured as painted.
- 26 mockup screens rendered in both themes; for every text node, icon and control the colour
  actually painted was read back and measured against the background actually behind it (89
  distinct pairs per theme).
- Every declared pair of the brand palette computed: WCAG 2 contrast ratio, and APCA lightness
  contrast (Lc) as a second opinion on perceived contrast. The APCA figures the brand README
  quotes for the logo blue (66, 29 and 44) came out the same here.
- The six chart colours run through a colour-blindness simulation (Machado 2009, full severity)
  for all three deficiencies, every pair compared in OKLab.
- Marks and colours of the alternatives taken from [RESEARCH-NOTES.md](RESEARCH-NOTES.md).

Thresholds used: 4.5:1 for text, 3:1 for large text, icons and the parts of a control that
identify it (WCAG 2.2 AA). APCA is reported, not used as a pass mark.

## Verdict

- **The brand work is careful, and honest about itself.** It tests 130 colour pairs, checks its
  chart colours for colour-blind readers, lightens the logo blue on dark for a measured reason,
  ships one-colour versions, and moved its own recommendation from A to C before it was pushed.
- **Direction C can go into the product now; it is not a finished mark.** In one colour it reads
  in the rail tile and as the master's avatar, in both themes. Open: "fm" already means radio,
  the lockup says the name twice in two different drawings, the counters close inside the 16 px
  favicon tile, and the master file is strokes, not outlines.
- **The palette passes its own test and fails in the UI.** The test covers text on plain
  backgrounds. The UI puts status text on tinted pills and uses the solid colours as dots and
  bars; that is where it breaks, mostly in light.
- **Light and dark are not yet equal.** Light fails measurable thresholds (status pills, the
  amber meter, the on switch). Dark passes them, but its secondary text and its red are much
  weaker to the eye than the ratios suggest, and its form fields nearly vanish.
- **The UI is consistent and well built, and too close to one alternative.** Same typeface, the
  same neutrals, an accent five degrees of hue away, and the same signature components as
  OpenBot. The structure can stay; the identity layer has to become Fleetmind's own.

None of this blocks building the UI. It blocks calling the logo and the tokens final.

## Fixes, in priority order

**P0: before the logo and the tokens go into the product.**

| # | Fix | Why |
|---|---|---|
| 1 | Deliver app icons as full-bleed squares with the mark inside the central 80 %, and keep the rounded ones as previews. | The icons have rounded corners baked in; a phone masks them again (3.4). |
| 2 | Draw a small-size cut for 24 px and below, and ship it as the favicon. Do not use the padded tile at 16 px. | Inside the 16 px tile C's counters are 1.3 to 1.4 px and close (1.4). |
| 3 | Darken the status and link text colours in light (2.4). | Green and red pills on cards measure 4.49 and 4.43:1; every status pill on `surface-2` measures 3.93 to 4.08:1. They need 4.5:1. |
| 4 | Draw free-standing status graphics (dots, meter fills, the on switch) in the status text colour, and keep the solid colours for fills that carry text or an icon (2.4). | As a graphic, amber measures 1.6 to 2.2:1 on every light surface, and green 2.5 to 2.9:1 on three of the five. |
| 5 | Lighten secondary text and red in dark (2.4). | They pass WCAG but sit at Lc 43 to 48, against Lc 61 to 82 in light. |
| 6 | Add to `build.py` the pairs the UI renders: status text on its own tint, the solid colours as graphics, and any two chart colours, not only neighbours. | All 130 pairs pass, and every failure above is outside the 130 (2.1). |
| 7 | One source for tokens. Three values differ between the brand and the mockups (3.1). | Two palettes will drift further once the UI adopts one of them. |

**P1: before the website, and before the mark is registered.**

| # | Fix | Why |
|---|---|---|
| 8 | Show the icon alone to a few people who do not know the product and ask what the app does. | "fm" reads as radio; only outsiders can say how strongly (1.2). |
| 9 | Rebuild the lockup: either draw the wordmark with the strokes of the symbol, or use the symbol alone for icons and the wordmark alone in headers. | "fm fleetmind" says the name twice, with two different f's and m's side by side (1.5). |
| 10 | Expand the strokes to outlines and settle the ball: attach it to the f or give it room. | Stroke-based master; the ball sits 0.6 px from the hook at 16 px and fuses with it in one colour (1.4). |
| 11 | Decide the accent on purpose (2.6). | The blue is 5° of hue from OpenBot's accent and 3° from Hermes Agent's blue. |
| 12 | Put distance between the UI and OpenBot in the identity layer: avatar shapes, the node strip, radius, display type (4.1). | A visitor who knows that product will read this one as a variant of it. |
| 13 | Add a token for the edge of a control that reaches 3:1, and use it on text fields, selects and the off switch (2.4, 4.2). | `border-strong` measures 1.3 to 1.7:1; fields differ from their background by 1.02 to 1.2:1. |
| 14 | Stagger the lightness of the chart colours (2.5). | Neighbours are safe; with four series, orange and ochre are the same colour to a protanope. |

**P2: polish.**

| # | Fix | Why |
|---|---|---|
| 15 | Keep the reason on a disabled menu item at full secondary-text contrast (4.2). | "Offline · last seen 2 h ago" measures 2.4:1 in light, 2.76:1 in dark. |
| 16 | Inline code inside the user's bubble: darken the chip instead of lightening it (4.2). | White on the lightened blue measures 3.42:1; on a darkened chip, 6.36:1. |
| 17 | Use one blue in the mockups for "unread" and the accent (3.1). | `#1f6feb` and `#2f6fe4` are two tokens for one colour. |
| 18 | Correct one usage rule: below 24 px, prefer the small-size cut or the bare one-colour symbol, not the favicon tile (1.4). | The tile scales the mark to 81 %; it is the smaller of the two. |
| 19 | In `preview.html`, show the mark in the approved layout (3.3). | The preview has a row of text navigation that the approved UI does not. |

## 1. Logo

### 1.1 The three directions

One rule runs through all three: a single blue circle is the mind, everything in ink is the
fleet. Scores are 1 to 5, a rough guide; one fatal flaw outweighs a total.

| | A · Formation | B · Lead | C · Conduct (recommended by the brand work) |
|---|---|---|---|
| Idea | 4: many machines follow one mind; said in one sentence | 2: an initial with a dot; the "lanes" do not read | 3: a ligature of the name; the "line of command" is a bonus few will see |
| Simplicity | 3: five separate parts | 5 | 3: four stems, a bar and a ball |
| Distinction | 2: a hierarchy pictogram | 2: one more rounded F in a crowded field | 3: the bar running into the m is its own |
| Memorability | 3: no single silhouette | 3 | 3: remembered, possibly as a radio |
| Relevance | 4 | 2 | 2 |
| Craft | 3: clean primitives, no small-size cut | 4 | 3: strokes not outlines; ball too close to the hook |
| Versatility | 2: needs colour and size to work | 5: one colour, reversed, 16 px | 4: one colour and the UI tile work; the 16 px tile does not |
| Longevity | 4: a concept, no effects | 3 | 3 |
| Colour | 3: accessible in both themes, not ownable | 3 | 3 |
| Typography | 2: wordmark is unmodified Inter | 2 | 3: the symbol is type, the wordmark is not drawn to match |
| **Total** | **30** | **31** | **30** |

The totals do not separate them; the reasoning has to.

- **Dropping A was right.** It has the richest idea and the weakest form: a hierarchy pictogram
  that turns into a die inside a tile and into specks at 16 px. The brand README now says as
  much.
- **C over B is defensible.** Both are initials. C has a shape of its own and a friendlier
  voice; B is sturdier at 16 px and carries no second meaning. Everything open in C can be
  fixed by drawing, except the radio reading, which needs a test (fix 8).
- **If the test goes badly, fall back to B, not to A.** B belongs to the same system (an ink
  letter and a blue mind) and already survives every size.

### 1.2 Originality

**Against the marks of the alternatives: no look-alike.** They are a lobster (two of them), a
lilac tile with two eyes, a starburst, a wing, a handoff glyph, an H built of blocks, a paperclip
and a mark in a black circle. None of the three directions resembles any of them.

**C** spells "fm", and those two letters already mean something: a radio band, and a domain
ending used by audio and podcast services. A lowercase, round "fm" in a rounded-square tile is
what a radio or podcast app looks like. The brand README names the risk and answers it with a
rule (show the mark with the word until it is known). That rule runs into the lockup problem in
1.5, and it cannot apply to a favicon or an app icon, where the mark is always alone.

**A** is the pictogram for "hierarchy": one shape on top, shapes below, in a triangle. In the
approved UI it would sit 100 px from the project selector and above the Fleet entry, which both
use that kind of icon. In a tile, five pips are a die. It also belongs to the family of
dot-cluster marks, next to a product with a neighbouring name: the device-management product
called Fleet uses six coloured dots on a white disc.

**B** is an initial. A bold rounded F with a dot beside it is hard to tell from the many F marks
that exist, and the dot reads as punctuation.

No trademark search was done by the brand work or by this review. One is needed before the mark
is registered or the website goes live.

### 1.3 Meaning and memorability

What a stranger keeps from C is two letters and a blue ball. The story behind it (the crossbar
is one line of command, the three legs of the m are machines, the ball is the mind) is a good
answer when someone asks; it is not what the mark says on its own. That is acceptable for a
monogram. Its job is to be recognised, and the bar that runs from the f into the m gives it
something to recognise.

The strongest idea in the brand work is the rule, not any one drawing: **the blue circle is the
mind.** It explains the product, nothing in the category uses it, and the UI can carry it
further than the logo does. Today the master's avatar is a rounded square like every machine;
making it the one circle in the interface would say "one mind, many machines" on every screen
(4.1).

### 1.4 Legibility at 16 px

Measured from the geometry of the pushed files and confirmed in the pixel renders. Taken as
legible: strokes, counters and gaps of at least 1.5 px, free-standing shapes of at least 4 px.

| | Parts at 16 px | Tightest gap at 16 px | Reads at 16 px |
|---|---|---|---|
| C, bare symbol | strokes 2.0 px, ball 2.5 px | counters 1.6 and 1.75 px; ball to hook 0.6 px | "fm", soft but recognisable; the ball fuses with the hook in one colour |
| C, favicon tile | strokes 1.6 px, ball 2.0 px | counters 1.3 and 1.4 px | Four grey bars; the mark is 12 px wide inside the tile |
| B, bare symbol | stroke 2.5 px, dot 2.9 px | 0.9 px between arm and dot | A clear F; the dot touches the arm |
| A, bare symbol | circle 4.4 px, squares 3.75 px | 0.7 to 1.25 px | A blue dot over four specks |
| A, favicon tile | circle 3.6 px, squares 3.05 px | 0.6 to 1.0 px | A smudge, 11 px wide |

- C's counters reach 1.5 px at 15 px as a bare symbol and at 18 px inside the tile. The claim
  "reads at 16 px" holds for the bare symbol and not for the favicon.
- The ball needs 38 px before its gap to the hook reaches 1.5 px. Below that, in one colour, the
  f grows a lump.
- The tile scales the mark to 81 %. The README's rule "below 24 px prefer the favicon tile or
  the one-colour symbol" should drop the tile: it is the smaller of the two.
- At the sizes the UI really uses (a glyph of about 20 px in the 32 px rail tile, larger in the
  master's avatar), C in one colour reads cleanly in both themes.
- The colour is right. The blue measures 3.9 to 4.7:1 on what it meets in light (the page, the
  rail, a white tile), and the lighter blue used on dark measures 6.02:1 on the dark page, where
  the brand blue would give 3.99:1.

### 1.5 What to change in C

- **A small-size cut.** For 24 px and below, either the symbol edge to edge with the counters
  opened to at least 32 units of the 256 grid (2 px at 16 px), or only the f and the ball. Ship
  it as the favicon and name the size where it takes over.
- **Outlines.** Expand the two strokes into filled shapes for the master file, then look at
  every junction: where the crossbar crosses the first stem of the m and ends inside its arch,
  the round caps can leave a lump.
- **The ball.** It is 10 units from the hook of the f. Make it a true ball terminal (one shape
  with the f) or give it at least 24 units of air. Detached at the top right, it also looks like
  the unread dot the app puts on a chat.
- **The lockup.** "fm" beside "fleetmind" says the name twice, and sets a round, single-weight f
  and m next to Inter's f and m. Two ways out: draw the wordmark with the strokes of the symbol,
  so the symbol is visibly the name's first and sixth letters; or never set them side by side,
  using the symbol for icons and avatars and a wordmark alone for headers. In the second case,
  make the dot of the "i" in "mind" the blue ball. That ties the wordmark to the rule and stops
  it being plain Inter.
- **The radio test** (fix 8), before money goes into a website or a registration.
- **Add to the README:** a clear-space diagram, the small-size cut, misuse examples, and the
  one-colour version on each tile the UI uses.

## 2. Palette

### 2.1 What is good, and what the test misses

The structure is right: neutral and accent ramps as primitives, semantic tokens that each point
at one primitive per theme, `light-dark()` as the single switch, status colours as text and
solid pairs, a dark-text token for amber fills. `build.py` fails the build on any of 130 pairs:
seven text roles on five backgrounds, text on the accent tint and on the solid fills, the logo
and chart colours as graphics, the order of the ramps, and neighbouring chart colours as a
protanope and a deuteranope see them. That is more than most palettes are held to.

What it does not hold: the pairs the UI actually paints.

- **Status text on its own tint.** The mockups build every status pill as the status colour on a
  14 % tint of itself, on top of whatever surface the pill sits on.
- **The solid colours as graphics.** They are tested as backgrounds for text, not as dots and
  bars against the page.
- **Small text in dark, by perception.** The brand work uses APCA to correct the logo blue on
  dark, and stops there.
- **Any two chart colours.** Neighbours are compared; a legend or a line chart needs every pair.
- **The edge of a control.** No token is required to reach 3:1 against a surface.

### 2.2 Light: measured failures

| Severity | Pair | Measured | Needs |
|---|---|---|---|
| High | `success` text on its 14 % tint over `surface` (the "Online" pill on a card) | 4.49 computed, 4.48 rendered | 4.5 |
| High | `danger` text on its tint over `surface` ("Failed", "Expired") | 4.43 | 4.5 |
| High | Any status text on its tint over `surface-2` | 3.93 to 4.08 | 4.5 |
| High | `warning-solid` as a dot or bar on any light surface | 1.62 to 2.22 | 3.0 |
| Medium | `success-solid` on `bg-subtle`, `surface`, `surface-2` (the on switch) | 2.93, 2.88, 2.53 | 3.0 |
| Low | `accent-text` and `info` on their tint over `surface` ("Running") | 4.50 | 4.5; no margin |

### 2.3 Dark: measured failures

| Severity | Pair | Measured | Needs |
|---|---|---|---|
| Medium | `danger` text on its tint over `surface-2` | 4.03 | 4.5 |
| Medium | `text-2` on every dark background | 5.1 to 7.0:1, but Lc 44 to 48 | Lc 60 for small labels |
| Medium | `danger` text on dark backgrounds | 4.9 to 6.7:1, but Lc 43 to 47 | Lc 60 |
| Low | `neutral-solid` as a graphic on `surface-2` | 2.83 | 3.0 |
| Low | `danger` text on `accent-subtle` | 4.45 | 4.5; an unlikely pairing |

Dark passes WCAG 2 almost everywhere, and that is misleading. WCAG 2 overstates light text on
dark backgrounds. By APCA the same secondary text that reads at Lc 61 to 82 in light reads at
Lc 44 to 48 in dark, and the UI sets it at 11 to 13 px: previews, metadata, subtitles, table
headers. This is the largest difference in quality between the two themes, and no contrast ratio
shows it. The brand work already made this argument for the logo blue; it applies to the text.

### 2.4 Replacement values

Hue held, lightness moved, each value measured again. They are proposals for the palette's
author, who should re-run the build with the pairs from fix 6.

| Token | Theme | Now | Proposed | Effect |
|---|---|---|---|---|
| `success` | light | `#116b3f` | `#0d5a33` | pill on `surface` 4.49 → 5.58; on `surface-2` 3.98 → 4.95 |
| `danger` | light | `#b3211f` | `#9a1b19` | 4.43 → 5.42; 3.93 → 4.80 |
| `warning` | light | `#7a5200` | `#6f4a00` | 4.60 → 5.17; 4.08 → 4.62 |
| `accent-text`, `info` | light | `#1a56c4` | `#184aa8` | 4.50 → 5.47; 3.99 → 4.85 |
| `text-2` | dark | `#9a9aa2` | `#b4b4bc` | on `surface` Lc 46 → 60 (5.96 → 8.08:1) |
| `danger` | dark | `#f26d70` | `#f79496` | on `surface` Lc 45 → 58; pill on `surface-2` 4.03 → 5.02 |
| edge of a control (new, or `border-strong` raised) | light | `#c4c4cb`: 1.27 to 1.73:1 | `#7c7c85` | 3.03 to 4.13:1 on every light surface |
| edge of a control | dark | `#3a3a3f`: 1.27 to 1.73:1 | `#77777f` | 3.22 to 4.40:1 on every dark surface |

The solid colours need no new values, only a narrower job. A dot, a meter fill or a switch that
stands on its own is a graphic and has to reach 3:1 against the surface; a pill that carries
text or an icon does not, because its content does the work. So draw free-standing graphics in
the status text colour (`success`, `warning`, `danger`), which measures 4.8:1 or more on every
light surface and 4.9:1 or more on every dark one, and keep `*-solid` for fills behind text or
an icon. The README currently gives both jobs to the solids.

### 2.5 Chart colours

The order (blue, orange, teal, ochre, violet, rose) keeps every neighbouring pair apart in all
three simulations, and all six clear 3:1 against every background in both themes. Two limits
remain.

- **Only neighbours are safe.** A chart with four series shows orange and ochre together: an
  OKLab distance of 0.008 for a protanope in light, 0.013 for a deuteranope in dark, against
  about 0.10 with full colour vision. With five series, blue and violet come out at 0.013 to
  0.032. Taking 0.10 as the distance below which two colours are at risk, no three of the six
  light colours stay apart in all three simulations; in dark, two sets of three do.
- **They share one lightness** (OKLCH L 0.54 to 0.58 in light, 0.67 to 0.69 in dark), so nothing
  separates them in greyscale or for a reader who cannot rely on hue.

Fix: alternate lightness between series (around L 0.45 and L 0.70 in light) and compare every
pair, not only neighbours. The README's rule to label series directly is right and should stay.

### 2.6 Is the accent ownable?

No. In OKLCH, `#2f6fe4` sits at hue 261°. OpenBot's interface accent (`#007cf7`) is at 256° and
Hermes Agent's blue (`#0000f2`) at 264°. Blue is also the commonest single colour among
developer-tool logos: 57 of the 295 in the reference set used for this review, ahead of every
other hue. Nobody will recognise Fleetmind by this colour.

That can be a deliberate choice, and the brand work makes it one: blue is "the mind", used for
the master, the user's side of the chat, links and focus, and deliberately shared by `info`.
Blue is also the safest accent for an interface, far from every other status hue and able to
carry white text. The honest options are:

- **Keep the blue, and accept that colour is not the identifier.** Then the mark, the wordmark
  and the circle-for-the-mind rule have to do all of it. This is the recommended route; it
  changes nothing that was approved.
- **Move the hue.** The bands free of both the alternatives and the status colours are narrow.
  Any candidate has to pass the same list: white or dark text on it at 4.5:1, 3:1 as a graphic
  on all ten backgrounds, at least 25° from every status hue and from the alternatives' colours.

## 3. Coherence with the UI

### 3.1 Token drift

The brand palette extends the mockups and matches them almost everywhere, including ink primary
buttons and the link blue. Three values differ.

| Role | `docs/mockups/style.css` | `docs/brand/palette.css` |
|---|---|---|
| `surface-2`, light | `#dfdfe4` | `#dcdce1`, the same value as `border` |
| Unread and "running" | `#1f6feb` | the accent, `#2f6fe4` |
| The teal used for a machine's avatar | `#0c7f69` | `#00826a` |

The mockups also have no `info`, no accent tint and no radius tokens. Take the brand file as the
source, rename the mockup variables to it one for one, and delete the second blue.

### 3.2 The mark in the product

In the mockups the mark lives in a 32 px tile filled with the text colour, drawn in one colour,
and the same glyph is the master's avatar on a blue tile. The brand work ships a one-colour file
for exactly that. Placed there:

- **C** reads as "fm" in both themes, in the rail tile and as the avatar (white on the accent
  measures 4.65:1). In two colours the ball is too small to see; one colour is the right call.
- **B** reads cleanly everywhere.
- **A** in one colour is five dots beside a network icon.

One decision is still open: the shape of the master's avatar. By the brand's own rule it should
be the circle.

### 3.3 The preview

- The applied example shows a rail and, beside it, a row of text navigation (Chat, Fleet,
  Artifacts, Audit). The approved UI has the rail and no such row. Show the mark where it will
  live.
- The website hero shows `docker compose up`. The command is real, but the install guide runs
  the setup first; a hero should not promise one step where there are two.
- The hero headline differs from the taglines proposed in [POSITIONING.md](POSITIONING.md).
  Harmless in a preview; pick one before the website.

### 3.4 App icons

`*-app-icon-*.svg` are 1024 px squares with a corner radius of 228 drawn in. The web UI is an
installable app, and phones apply their own mask: a platform that masks icons will cut a second
curve into the baked corners, and a platform that does not will show the transparent corners on
whatever is behind them. Deliver a full-bleed square with the mark inside the central 80 %, and
keep the rounded version only as a preview. Making the dark tile the default for favicons is a
good call; it holds on light and dark browser chrome.

## 4. UI mockups

### 4.1 Look-alike risk

The mockups took a chat app as their style reference, and the result is closer to it than
"inspired by". Shared with OpenBot, as seen in the app and in its public store screenshots:

- **Typeface:** Inter in both.
- **Neutrals:** `#f5f5f7` and `#131314` here; `#f5f5f6` and `#1a1a1a` there.
- **Accent:** blue, 5° of hue apart.
- **Signature components:** a pinned row of avatars with a name and a one-line caption above the
  list; "All" and "Unread" tabs; two-line previews with a badge on the avatar's corner; a
  floating pill title above the conversation; a collapsed "N steps" row; a file card with a
  green file icon; an approval card with neutral Allow and Deny pills; a round plus button
  beside a pill composer; a search pill at the foot of the list; chats on the left and the work
  on the right.

Each of these is a common pattern, and none is anyone's property. Together, with the same type
and colour, they read as one product's look. What already sets Fleetmind apart is worth
strengthening: the labelled icon rail, glyph avatars instead of mascots, the target selector,
the model selector, the Work panel with real task state.

Ways to add distance without touching the approved structure:

1. **Avatars by the brand's rule.** A circle for the master, rounded squares for machines. It
   costs one class and changes the first thing the eye lands on.
2. **Turn the node strip into something only this product has.** Replace "avatar plus caption"
   with a compact fleet bar: each machine with its load or memory meter and a worker count. It
   is more useful and it is no longer the other product's agent row.
3. **Use the brand's radius tokens.** The brand defines 8, 12 and 18 px and keeps full pills for
   buttons and badges. The mockups, like the reference app, make the header, the search field
   and the composer full pills too. Moving those three to the radius tokens gives the interface
   a different outline.
4. **A display face that is not Inter** for the wordmark and for website headlines. The UI text
   can stay as it is.
5. **The accent**, if it moves (2.6).

### 4.2 Accessibility, measured on the rendered mockups

Shared by both themes unless noted.

| Severity | Where (`docs/mockups/style.css`) | Measured | Needs |
|---|---|---|---|
| High, light | `.badge--ok`, `.badge--bad` on cards (fleet, node, project, accounts, history) | 4.48, 4.43 | 4.5 |
| High, light | `progress.is-high`: the amber fill of a meter that is running high, on its track | 1.67 (6.45 in dark) | 3.0 |
| Medium, light | The on state of `.switch` | 2.88 (4.82 in dark) | 3.0 |
| Low, light | `.st-wait`: the amber "waiting" badge on an avatar, against the ring around it | 2.04 | note only; its dark icon measures 8.37 |
| Medium | The off state of `.switch` against its card | 1.06 light, 1.08 dark | 3.0 |
| Medium | Text fields and selects against their card (`.input`, `select`) | 1.20 light, 1.02 dark | 3.0 |
| Medium | `.search` against the page | 1.10 light, 1.12 dark | 3.0 |
| Medium | The reason on a disabled menu item (`.menu__sub`) | 2.40 light, 2.76 dark | 4.5 |
| Low | `code` inside the user's bubble (`.msg--me .bubble code`) | 3.42 | 4.5 |
| Low | Icons inside disabled menu items | 2.25 light, 2.67 dark | exempt as disabled; note only |

On the fields: a filled shape that differs from its background by 1.02 to 1.2:1 is the only
thing marking where to type. The placeholder and the icon help in the search box; a settings
form has neither. An outline at 3:1 fixes all of them at once (fix 13). In dark the settings
inputs are the weakest spot in the whole UI: the field and the card are the same grey.

On the disabled items: a disabled control is exempt from contrast rules, but the plan says an
unavailable model or node is shown greyed "with the reason". The reason is information and has
to be readable; grey the name, not the explanation.

On blue: it is the brand, the primary fill, links, the focus ring, the unread count, the
"running" state and the user's own bubble. The brand work chose that on purpose, and in the chat
list the states still differ by shape (a count, a spinner, a filled tile), so nothing is carried
by colour alone. Keep it that way wherever blue is added.

The amber meter is the one place where a state is carried by colour alone: a meter that is
running high looks like any other except for its hue. The number beside it helps; an icon or
the word would settle it.

Not failures, and worth saying: status badges pair their colour with an icon and a word, the
composer stays enabled while tasks run, there are rules for forced colours and reduced motion,
the online dot holds 3.17:1 against its ring in light, and the focus ring measures 4.37:1 or
more on every background in both themes.

### 4.3 Light and dark

Both themes are complete, with the same layout and no screen where one is missing. The gap is in
finish:

- **Light** carries the hard failures: status pills, the amber meter, the on switch. It has the
  better secondary text and clearer form fields.
- **Dark** carries the soft ones: weak secondary and red text, form fields that merge with their
  cards, and no shadow or outline to lift menus and pills from the page.

The values in 2.4, the rule in fix 4 and the edge token in fix 13 bring both to the same
standard. After them, re-run the measurement on the rendered screens, not on the token list.

## 5. Not checked

- No trademark or name search for "Fleetmind" or for any of the marks.
- No test with people: not of the "fm" reading, and not on a real phone or a low-resolution
  display.
- No screen reader pass; this review covers colour, shape and layout.
- The colour-blindness figures come from a simulation and show risk, not what a given person
  sees.
- The mockups were measured as static pages. Hover, focus and pressed states were read from the
  stylesheet, not exercised.
- Motion, the phone layouts of the mockups beyond two screens, and the implemented web UI on the
  milestone branches were not reviewed.
