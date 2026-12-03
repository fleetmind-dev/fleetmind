#!/usr/bin/env python3
"""Generate the Fleetmind brand files: logos/*.svg, palette.css, tokens.json and preview-data.js.

    pip install fonttools brotli
    python3 docs/brand/build.py

The wordmark is Geologica (fonts/, SIL OFL) outlined to paths, so the logo files need no font.
The script fails when a text pair is below WCAG AA (4.5:1), including status text on its own
tint; when a graphic (logo, focus ring, solid fill, control outline, chart mark, app-icon mark) is
below 3:1 on a background it is used on; when small text reads weaker than APCA Lc 60 in either
theme; when a ramp is out of lightness order or holds a step no token uses; when any two chart
colours are too close for full, protan, deutan or tritan colour vision; or when the success fill
is too close to the accent fill for full, protan or deutan vision.
"""
import json
import math
from itertools import combinations
from pathlib import Path

from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

HERE = Path(__file__).parent
OUT = HERE / "logos"

# ---------- palette ----------
# Primitives: one ramp per hue, light to dark, built in OKLCH with the hue held. Components never
# use these directly. Each step exists because a token needs it.

RAMPS = {
    "gray": {  # neutrals tinted toward pine green (OKLCH hue 165), 15 degrees from the accent
        "0": "#ffffff", "50": "#f1f6f3", "75": "#ecf2ef", "100": "#e8efeb", "150": "#e1e8e5", "200": "#d6dfda",
        "250": "#ced7d3", "400": "#b3beb8", "500": "#69766f", "600": "#515f58", "750": "#2e3833", "800": "#222b26",
        "850": "#1a231f", "875": "#141b18", "900": "#0e1411", "950": "#09120e", "1000": "#070d0a",
    },
    "teal": {  # the one accent (OKLCH hue 180); 500 is the brand colour, 600 the darker fill that white text can sit on
        "50": "#cff9ef", "200": "#9de5d6", "300": "#8dd5c6", "400": "#6cb8a9", "500": "#0f9d8a", "600": "#0f8373",
        "700": "#117062", "800": "#11594e", "950": "#04332c",
    },
    # hue 146, turned toward yellow-green to stand apart from the accent; the fill is 600 on light and 400 on dark
    "green": {"300": "#56da69", "400": "#39ad4b", "600": "#218534", "800": "#0a571b"},
    "amber": {"300": "#efb14e", "600": "#9b6900", "800": "#6d4900", "950": "#1e1100"},
    "red": {"300": "#fca59c", "500": "#d73334", "800": "#99151b"},
    # chart-only hues: 600 on light surfaces, 400 on dark ones; lightness is staggered between series
    "magenta": {"400": "#e867c3", "600": "#cf24a8"},
    "orange": {"400": "#f4b582", "600": "#6c380c"},
    "blue": {"400": "#99d2fb", "600": "#186bec"},
    "olive": {"400": "#879e23", "600": "#6c7e1a"},
    "violet": {"400": "#7f52f5", "600": "#5d238d"},
}

SEMANTIC = {  # role -> (primitive on light, primitive on dark)
    "bg": ("gray-50", "gray-900"),
    "bg-subtle": ("gray-100", "gray-1000"),
    "surface": ("gray-150", "gray-850"),
    "surface-2": ("gray-200", "gray-800"),
    "raised": ("gray-0", "gray-875"),
    "border": ("gray-250", "gray-750"),
    # outlines that must be seen (text fields, selects, the off switch): 3:1 on every background
    "border-strong": ("gray-500", "gray-500"),
    "text": ("gray-950", "gray-75"),
    "text-2": ("gray-600", "gray-400"),
    # the fill is one step darker than the brand colour: white text on the brand teal measures 3.4:1
    "accent": ("teal-600", "teal-600"),
    "accent-hover": ("teal-700", "teal-700"),
    "on-accent": ("gray-0", "gray-0"),
    "accent-text": ("teal-800", "teal-300"),
    "accent-subtle": ("teal-50", "teal-950"),
    "accent-border": ("teal-200", "teal-800"),
    "focus": ("teal-800", "teal-300"),
    "success": ("green-800", "green-300"),
    # lighter than the accent fill on dark, where the contrast rules leave room: lightness is what tritan vision keeps
    "success-solid": ("green-600", "green-400"),
    "on-success-solid": ("gray-0", "gray-950"),
    "warning": ("amber-800", "amber-300"),
    "warning-solid": ("amber-600", "amber-300"),
    "on-warning-solid": ("gray-0", "amber-950"),
    "danger": ("red-800", "red-300"),
    "danger-solid": ("red-500", "red-500"),
    # info shares the accent hue on purpose: the UI shows "running" and "unread" in the brand colour
    "info": ("teal-800", "teal-300"),
    "info-solid": ("teal-600", "teal-600"),
    "neutral-solid": ("gray-500", "gray-500"),
    "logo-ink": ("gray-950", "gray-75"),
    # the brand colour on light; a lighter, calmer step on dark, so the mind carries a similar weight on both
    "logo-accent": ("teal-500", "teal-400"),
}

# categorical, used in this order; hue and lightness both change from one series to the next
CHART = [("teal-700", "teal-500"), ("magenta-600", "magenta-400"), ("orange-600", "orange-400"),
         ("blue-600", "blue-400"), ("olive-600", "olive-400"), ("violet-600", "violet-400")]

THEMES = ("light", "dark")
FONT = '"Geologica", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
MONO = 'ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace'
RADIUS = {"sm": "8px", "md": "12px", "lg": "18px", "pill": "999px"}
RADIUS_RULE = ("An icon tile inside a rounded container takes the container's radius minus the gap between the two "
               "(inner = outer - inset, never below 0); a tile that sits flush with the edge takes the container's radius.")
RADIUS_INNER = "max(0px, calc(var(--fm-nest-radius, 0px) - var(--fm-nest-inset, 0px)))"


def prim(ref):
    hue, step = ref.rsplit("-", 1)
    return RAMPS[hue][step]


def sem(role, theme):
    return prim(SEMANTIC[role][theme])


# ---------- colour maths ----------

# Machado, Oliveira & Fernandes (2009) colour-vision-deficiency matrices, severity 1.0, linear RGB
MACHADO = {
    "protan": ((0.152286, 1.052583, -0.204868), (0.114503, 0.786281, 0.099216), (-0.003882, -0.048116, 1.051998)),
    "deutan": ((0.367322, 0.860646, -0.227968), (0.280085, 0.672501, 0.047413), (-0.011820, 0.042940, 0.968881)),
    "tritan": ((1.255528, -0.076749, -0.178779), (-0.078411, 0.930809, 0.147602), (0.004733, 0.691367, 0.303900)),
}
OKLAB_LMS = ((0.4122214708, 0.5363325363, 0.0514459929), (0.2119034982, 0.6806995451, 0.1073969566),
             (0.0883024619, 0.2817188376, 0.6299787005))


def srgb(hex_):
    return [int(hex_[i:i + 2], 16) / 255 for i in (1, 3, 5)]


def linear(hex_):
    return [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in srgb(hex_)]


def ratio(a, b):
    """WCAG 2 contrast ratio."""
    la, lb = sorted((0.2126 * r + 0.7152 * g + 0.0722 * b_ for r, g, b_ in (linear(a), linear(b))), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def apca(text, bg):
    """APCA-W3 0.0.98G lightness contrast Lc, as a magnitude: how strong text reads, whatever the polarity."""
    def y(hex_):
        v = sum(k * c ** 2.4 for k, c in zip((0.2126729, 0.7151522, 0.0721750), srgb(hex_)))
        return v + (0.022 - v) ** 1.414 if v < 0.022 else v
    yt, yb = y(text), y(bg)
    s = (yb ** 0.56 - yt ** 0.57) * 1.14 if yb > yt else (yb ** 0.65 - yt ** 0.62) * 1.14
    return max(0.0, abs(s) - 0.027) * 100 if abs(s) >= 0.1 else 0.0


def oklab(rgb):
    l, m, s = (sum(k * c for k, c in zip(row, rgb)) ** (1 / 3) for row in OKLAB_LMS)
    return (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)


def delta_e(a, b, cvd=None):
    """OKLab distance x100, optionally as seen with a colour-vision deficiency."""
    pts = []
    for hex_ in (a, b):
        rgb = linear(hex_)
        if cvd:
            rgb = [min(1, max(0, sum(k * c for k, c in zip(row, rgb)))) for row in MACHADO[cvd]]
        pts.append(oklab(rgb))
    return 100 * math.dist(*pts)


# ---------- checks ----------
# Every pair below is one the interface paints. Text needs 4.5:1, a part of a control or a graphic 3:1.

TEXT_ROLES = ["text", "text-2", "accent-text", "success", "warning", "danger", "info"]
BACKGROUNDS = ["bg", "bg-subtle", "surface", "surface-2", "raised"]
# where the logo in colour may sit; on the other surfaces the one-colour mark is used, in the text colour
LOGO_BACKGROUNDS = ["bg", "raised"]
# a status pill is the status text on a tint of itself, laid over whatever is behind it
TINT = {"accent-text": 0.14, "success": 0.14, "warning": 0.16, "danger": 0.14, "info": 0.14}
# drawn on their own against a background: focus ring, dots, meter fills, switches, field outlines
GRAPHICS = ["focus", "accent", "success-solid", "warning-solid", "danger-solid", "info-solid", "neutral-solid",
            "border-strong"]
SOLIDS_UNDER_WHITE = ["accent", "accent-hover", "info-solid", "danger-solid", "neutral-solid"]
PAIRS = (  # (foreground role, background role, minimum ratio)
    [(t, b, 4.5) for t in TEXT_ROLES for b in BACKGROUNDS]
    + [(t, "accent-subtle", 4.5) for t in ("text", "text-2", "accent-text")]
    + [("on-accent", b, 4.5) for b in SOLIDS_UNDER_WHITE]
    + [("on-success-solid", "success-solid", 4.5), ("on-warning-solid", "warning-solid", 4.5),
       ("bg", "text", 4.5)]  # the primary button: text colour as the fill, background colour as the label
    + [(g, b, 3.0) for g in GRAPHICS for b in BACKGROUNDS]
    + [(g, b, 3.0) for g in ("logo-ink", "logo-accent") for b in LOGO_BACKGROUNDS]
)
# roles the interface sets at 11 to 13 px; WCAG 2 overstates light text on dark, so these are also held to APCA
SMALL_TEXT = ["text-2", "accent-text", "success", "warning", "danger", "info"]
MIN_LC = 60
MIN_CHART_DISTANCE = 8  # OKLab x100, for every pair of series and every kind of colour vision
# The success green is the accent's neighbour on the hue wheel, so that pair is measured as well: the
# fills (dots, switches, meter fills), then the text. The floor holds the fills, for full, protan and
# deutan vision. Tritan vision tells a green from a teal by lightness alone, and on light the contrast
# rules tie both fills to one lightness, so tritan and the text pair are reported, not enforced.
NEIGHBOURS = [("success-solid", "accent"), ("success", "accent-text")]
MIN_FILL_DISTANCE = 8


def over(fg, bg, alpha):
    """A colour at some opacity over a background, composited as a browser does."""
    return "#" + "".join(f"{round(alpha * int(fg[i:i + 2], 16) + (1 - alpha) * int(bg[i:i + 2], 16)):02x}"
                         for i in (1, 3, 5))


def by_vision(a, b):
    """OKLab distance x100 between two colours for full, protan, deutan and tritan vision."""
    return {cvd or "full": delta_e(a, b, cvd) for cvd in (None, *MACHADO)}


def contrast_table():
    """Every measured pair as (label, theme, foreground, background, ratio, minimum)."""
    rows = []
    for i, theme in enumerate(THEMES):
        rows += [(f"{f} on {b}", theme, sem(f, i), sem(b, i), ratio(sem(f, i), sem(b, i)), need) for f, b, need in PAIRS]
        for t, alpha in TINT.items():
            for b in BACKGROUNDS:
                tint = over(sem(t, i), sem(b, i), alpha)
                rows.append((f"{t} on its tint over {b}", theme, sem(t, i), tint, ratio(sem(t, i), tint), 4.5))
        rows += [(f"chart-{n} on {b}", theme, prim(c[i]), sem(b, i), ratio(prim(c[i]), sem(b, i)), 3.0)
                 for b in BACKGROUNDS for n, c in enumerate(CHART, 1)]
    return rows


def check():
    for name, ramp in RAMPS.items():
        light = [oklab(linear(v))[0] for v in ramp.values()]
        assert light == sorted(light, reverse=True), f"{name} ramp is not ordered light to dark"
    used = {ref for pair in [*SEMANTIC.values(), *CHART] for ref in pair}
    unused = [f"{hue}-{k}" for hue, ramp in RAMPS.items() for k in ramp if f"{hue}-{k}" not in used]
    assert not unused, f"primitives no token uses: {unused}"
    rows = contrast_table()
    bad = [r for r in rows if r[4] < r[5]]
    assert not bad, f"contrast failures: {bad}"
    lc, apart, near = {}, {}, {}
    for i, theme in enumerate(THEMES):
        lc[theme] = min((apca(sem(t, i), sem(b, i)), t, b) for t in SMALL_TEXT for b in BACKGROUNDS)
        assert lc[theme][0] >= MIN_LC, f"small text too weak in {theme}: {lc[theme]}"
        series = [by_vision(prim(a[i]), prim(b[i])) for a, b in combinations(CHART, 2)]
        apart[theme] = {v: min(d[v] for d in series) for v in series[0]}
        assert min(apart[theme].values()) >= MIN_CHART_DISTANCE, f"chart colours too close in {theme}: {apart[theme]}"
        near[theme] = [by_vision(sem(a, i), sem(b, i)) for a, b in NEIGHBOURS]
        assert min(near[theme][0][v] for v in ("full", "protan", "deutan")) >= MIN_FILL_DISTANCE, \
            f"success fill too close to the accent fill in {theme}: {near[theme][0]}"
    return rows, lc, apart, near


# ---------- palette files ----------

def write_palette(near, inline):
    var = lambda ref: f"var(--fm-{ref})"  # noqa: E731
    pair = lambda l, d: var(l) if l == d else f"light-dark({var(l)}, {var(d)})"  # noqa: E731
    prims = "\n".join(f"  --fm-{hue}-{k}: {v};" for hue, ramp in RAMPS.items() for k, v in ramp.items())
    sems = "\n".join(f"  --fm-{k}: {pair(*v)};" for k, v in SEMANTIC.items())
    chart = "\n".join(f"  --fm-chart-{n}: {pair(*c)};" for n, c in enumerate(CHART, 1))
    radius = "\n".join(f"  --fm-radius-{k}: {v};" for k, v in RADIUS.items())
    (HERE / "palette.css").write_text(f"""/* Fleetmind palette. Generated by build.py; edit there.
   Components use only the semantic tokens (--fm-bg, --fm-text, --fm-accent...).
   Primitives (--fm-gray-*, --fm-teal-*...) exist to define semantic tokens.
   Theme: follows the system; data-theme="light|dark" on <html> forces one,
   and color-scheme on any element switches that subtree. */

:root {{
  color-scheme: light dark;
  --fm-font: {FONT};
  --fm-mono: {MONO};
{radius}

  /* primitives */
{prims}

  /* semantic */
{sems}

  /* charts: categorical, use in order */
{chart}
}}

:root[data-theme="light"] {{ color-scheme: light; }}
:root[data-theme="dark"] {{ color-scheme: dark; }}

/* Concentric corners. An icon tile inside a rounded container takes the container's radius minus
   the gap between the two (inner = outer - inset, never below 0); a tile that sits flush with the
   edge takes the container's radius. The container sets --fm-nest-radius (its own radius) and
   --fm-nest-inset (the gap to the tile); the tile uses border-radius: var(--fm-radius-inner).
   Declared on every element, so it resolves against the nearest container that sets the two. */
* {{ --fm-radius-inner: {RADIUS_INNER}; }}
""")
    tokens = {
        "$description": "Fleetmind design tokens. Generated by build.py.",
        "primitive": RAMPS,
        "semantic": {t: {k: sem(k, i) for k in SEMANTIC} for i, t in enumerate(THEMES)},
        "chart": {t: [prim(c[i]) for c in CHART] for i, t in enumerate(THEMES)},
        "font": {"sans": "Geologica", "mono": "ui-monospace"},
        "radius": RADIUS,
        "radius-inner": {"rule": RADIUS_RULE, "css": RADIUS_INNER},
    }
    (HERE / "tokens.json").write_text(json.dumps(tokens, indent=2) + "\n")
    # what preview.html draws and measures, so the page cannot drift from this file
    data = {
        "ramps": {hue: list(ramp) for hue, ramp in RAMPS.items()}, "semantic": list(SEMANTIC),
        "chart": [c[0].rsplit("-", 1)[0] for c in CHART], "backgrounds": BACKGROUNDS, "smallText": SMALL_TEXT,
        "minLc": MIN_LC, "pairs": [list(p) for p in PAIRS] + [[t, b, 4.5, a] for t, a in TINT.items() for b in BACKGROUNDS]
        + [[f"chart-{n}", b, 3.0] for b in BACKGROUNDS for n in range(1, len(CHART) + 1)],
        "near": {t: [{k: round(v, 1) for k, v in d.items()} for d in near[t]] for t in THEMES}, "minFill": MIN_FILL_DISTANCE,
        "inline": inline,
    }
    (HERE / "preview-data.js").write_text("// Generated by build.py; edit there.\nwindow.FM = " + json.dumps(data, indent=1) + ";\n")


# ---------- logo ----------
# The symbol is drawn on a 256 grid: a chevron 48 units thick with round ends and, one lane (26 units)
# ahead of its tip, a circle. The chevron is the fleet; the circle is the mind. The small-size cut, for
# 24 px and below and for the favicon, opens the lane to 34 units. The parts carry the classes that
# motion.css animates (fm-ink, fm-dot, fm-word); in a file used as an image they do nothing.

CHEVRON = ("M90.06 128L23.03 195.03A24 24 0 1 0 56.97 228.97L140.97 144.97A24 24 0 0 0 140.97 111.03"
           "L56.97 27.03A24 24 0 1 0 23.03 60.97L90.06 128Z")
MIND = {"master": (210, 128, 36), "small": (216, 128, 34)}  # cut -> circle (cx, cy, r)
BOX = {"master": (16, 20, 246, 236), "small": (16, 20, 250, 236)}  # cut -> visible box (x0, y0, x1, y1)

# colourway -> (ink, mind); "mono" takes the text colour, for use as a UI icon
WAYS = {t: (sem("logo-ink", i), sem("logo-accent", i)) for i, t in enumerate(THEMES)} | {"mono": ("currentColor",) * 2}
# app-icon tile -> (tile, ink, mind); "solid" is the brand colour with the whole mark in white
TILES = {"light": (sem("raised", 0), *WAYS["light"]), "dark": (sem("bg", 1), *WAYS["dark"]),
         "solid": (prim("teal-500"), prim("gray-0"), prim("gray-0"))}
WORDMARK_WEIGHT = 640


def paint(ink, mind, cut="master"):
    cx, cy, r = MIND[cut]
    return (f'<path class="fm-ink" d="{CHEVRON}" fill="{ink}"/>\n'
            f'<circle class="fm-dot" cx="{cx}" cy="{cy}" r="{r}" fill="{mind}"/>')


def wordmark(size_target_asc=108):
    """'fleetmind' in Geologica, baseline at y=0. Returns (path d, dot of the i as (cx, cy, r), width, ascender)."""
    font = instantiateVariableFont(TTFont(HERE / "fonts" / "geologica-latin-wght-normal.woff2"), {"wght": WORDMARK_WEIGHT})
    gs, cmap, hmtx = font.getGlyphSet(), font.getBestCmap(), font["hmtx"]
    bp = BoundsPen(gs)
    gs[cmap[ord("l")]].draw(bp)
    s = size_target_asc / bp.bounds[3]
    # shortcut: tracking only, no GPOS kerning; fine for this lowercase word, revisit for other strings
    track = -0.015 * font["head"].unitsPerEm
    x, parts, dot = 0.0, [], None
    for ch in "fleetmind":
        g = cmap[ord(ch)]
        if ch == "i":  # the dot is drawn on its own, as a true circle, so it can be the mind
            rec = DecomposingRecordingPen(gs)
            gs[g].draw(rec)
            contours = [[]]
            for op, pts in rec.value:
                if op == "moveTo" and contours[-1]:
                    contours.append([])
                contours[-1] += pts
            top = max(contours, key=lambda c: min(y for _, y in c))
            xs, ys = [px for px, _ in top], [py for _, py in top]
            dot = ((x + (min(xs) + max(xs)) / 2) * s, -(min(ys) + max(ys)) / 2 * s, (max(xs) - min(xs)) / 2 * s)
            g = cmap[0x131]  # dotless i
        pen = SVGPathPen(gs, ntos=lambda v: f"{v:.1f}".rstrip("0").rstrip("."))
        gs[g].draw(TransformPen(pen, (s, 0, 0, -s, x * s, 0)))
        parts.append(pen.getCommands())
        x += hmtx[cmap[ord(ch)]][0] + track
    return " ".join(parts), dot, (x - track) * s, size_target_asc


def svg(w, h, body, title="Fleetmind"):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:g} {h:g}" role="img" aria-label="{title}">'
            f"<title>{title}</title>\n{body}\n</svg>\n")


def tile(way, size, radius, share, cut="master"):
    """The symbol centred on a solid tile, its longer side taking `share` of the tile."""
    bg, ink, mind = TILES[way]
    x0, y0, x1, y1 = BOX[cut]
    k = share * size / max(x1 - x0, y1 - y0)
    dx, dy = size / 2 - k * (x0 + x1) / 2, size / 2 - k * (y0 + y1) / 2
    return (f'<rect width="{size}" height="{size}" rx="{radius}" fill="{bg}"/>\n'
            f'<g transform="translate({dx:.2f} {dy:.2f}) scale({k:.4f})">{paint(ink, mind, cut)}</g>')


def write_logos():
    """Writes logos/*.svg. Returns the markup preview.html inlines for the motion demos."""
    OUT.mkdir(exist_ok=True)
    d, (cx, cy, r), ww, asc = wordmark()
    # the letters and the dot of the i, baseline at y=0, as one group; the dot is ink unless it is the mind
    word = lambda at, ink, mind=None: (  # noqa: E731
        f'<g class="fm-word" transform="translate({at})" fill="{ink}"><path d="{d}"/><circle cx="{cx:.1f}" cy="{cy:.1f}" '
        f'r="{r:.1f}"' + (f' class="fm-dot" fill="{mind}"' if mind else "") + "/></g>")
    top = r - cy - asc + 4  # the dot of the i rises above the l
    x0, _, x1, _ = BOX["master"]
    tx, base = x1 + 44, 128 + asc / 2  # lockup: symbol, a gap of 44, then the wordmark, centred on the symbol
    lockup = lambda ink, mind: (f'<g transform="translate({-x0} 0)">{paint(ink, mind)}</g>\n'  # noqa: E731
                                + word(f"{tx - x0:g} {base:g}", ink))  # one accent per lockup: the dot of the i stays ink
    for way in THEMES:
        ink, mind = WAYS[way]
        # the wordmark alone: here the dot of the i is the mind
        (OUT / f"wordmark-{way}.svg").write_text(svg(round(ww), round(asc + top + 4), word(f"0 {asc + top:.1f}", ink, mind)))
        (OUT / f"horizontal-{way}.svg").write_text(svg(round(tx - x0 + ww), 256, lockup(ink, mind)))
    for way, colours in WAYS.items():
        (OUT / f"symbol-{way}.svg").write_text(svg(256, 256, paint(*colours)))
        (OUT / f"symbol-small-{way}.svg").write_text(svg(256, 256, paint(*colours, "small")))
    for way, (bg, ink, mind) in TILES.items():
        assert min(ratio(ink, bg), ratio(mind, bg)) >= 3, f"the mark is below 3:1 on the {way} app-icon tile"
        # app icon: rounded for stores and previews; full-bleed, inside the safe circle, for platforms that cut their own mask
        (OUT / f"app-icon-{way}.svg").write_text(svg(1024, 1024, tile(way, 1024, 228, 0.62)))
        (OUT / f"app-icon-maskable-{way}.svg").write_text(svg(1024, 1024, tile(way, 1024, 0, 0.56)))
    # favicon: the bare small-size cut; its ink follows the colour scheme of the browser
    (li, lm), (di, dm) = WAYS["light"], WAYS["dark"]
    scheme = (f"<style>.fm-ink{{fill:{li}}}.fm-dot{{fill:{lm}}}"
              f"@media (prefers-color-scheme:dark){{.fm-ink{{fill:{di}}}.fm-dot{{fill:{dm}}}}}</style>")
    (OUT / "favicon.svg").write_text(svg(256, 256, scheme + "\n" + paint(li, lm, "small")))
    return {"chevron": CHEVRON, "mind": MIND["master"], "lockup": lockup(*WAYS["light"]), "lockupWidth": round(tx - x0 + ww)}


if __name__ == "__main__":
    rows, lc, apart, near = check()
    write_palette(near, write_logos())
    text = min((r for r in rows if r[5] == 4.5), key=lambda r: r[4])
    part = min((r for r in rows if r[5] == 3.0), key=lambda r: r[4])
    print(f"ok: {len(rows)} contrast pairs pass; lowest text pair {text[0]} ({text[1]}) {text[4]:.2f}:1; "
          f"lowest graphic {part[0]} ({part[1]}) {part[4]:.2f}:1")
    icon = min((min(ratio(ink, bg), ratio(mind, bg)), way) for way, (bg, ink, mind) in TILES.items())
    print(f"ok: app-icon marks are 3:1 or better on their tiles; lowest {icon[0]:.2f}:1 on the {icon[1]} tile")
    show = lambda d: ", ".join(f"{k} {v:.1f}" for k, v in d.items())  # noqa: E731
    for theme in THEMES:
        v, t, b = lc[theme]
        print(f"ok: small text in {theme}: weakest {t} on {b} at Lc {v:.0f} (>= {MIN_LC})")
        print(f"ok: chart colours in {theme}, closest pair by vision: {show(apart[theme])} (>= {MIN_CHART_DISTANCE})")
        fills, words = near[theme]
        print(f"ok: success against the accent in {theme}: fills {show(fills)} (>= {MIN_FILL_DISTANCE} for full, protan, "
              f"deutan); text {show(words)}")
