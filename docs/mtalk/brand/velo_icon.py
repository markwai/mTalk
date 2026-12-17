"""Paints the Velo app icon options: a raptor track as a transparent
watercolour wash, in the manner of Tide's wave mark.

The method is Tide's (paint-onboarding-art.py): Beer-Lambert pigment
absorbance over a paper colour, cold-press tooth from `paper_height`, fbm
blooms, a re-thresholded soft mask for the brushed edge, pigment beading at
the wash edge, and reserved (unpainted) strokes for the light rim and the
dry-brush streaks. Only the pigments (emerald instead of sea blue) and the
mark (track.py) differ.

Run:  uv run --python 3.11 --with numpy --with pillow --with scipy --with shapely velo_icon.py [out-dir] [option ...]
"""
import os
import sys
import numpy as np
from scipy import ndimage as ndi
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import track

OUT = sys.argv[1] if len(sys.argv) > 1 else "."
os.makedirs(OUT, exist_ok=True)
N = track.ICON
PAPER = np.array([0.957, 0.918, 0.843], np.float32)        # Tide --paper #f4ead7
# Tide's icon sheet runs from a cool cream at the top to PAPER-warm at the bottom.
PAPER_TOP = np.array([248.4, 245.1, 236.3], np.float32) / 255
PAPER_BOTTOM = np.array([241.0, 232.0, 213.3], np.float32) / 255
# Dark tile: Tide's navy gradient (darker at the top) turned to forest green.
NIGHT_TOP = np.array([8, 31, 23], np.float32) / 255
NIGHT_BOTTOM = np.array([15, 52, 38], np.float32) / 255

RIM = 10.0       # width of the light rim, like the 21-unit crest stroke centred on Tide's outline
TOOTH = 1.4      # paper tile scale; matches the grain size in Tide's icon

# Three green pigments standing in for Tide's turquoise / cerulean / deep blue.
A_JADE = np.array([0.58, 0.105, 0.26], np.float32)    # pale jade first wash
A_EMER = np.array([1.75, 0.36, 0.62], np.float32)     # emerald body
A_DEEP = np.array([2.30, 1.00, 0.95], np.float32)     # viridian-black for the deep end


def gnoise(shape, sigma, seed, wrap=False):
    r = np.random.default_rng(seed).standard_normal(shape).astype(np.float32)
    f = ndi.gaussian_filter(r, sigma, mode="wrap" if wrap else "reflect")
    f -= f.mean()
    return f / (f.std() + 1e-8)


def fbm(shape, sigma, octaves, seed, wrap=False, gain=0.5, aniso=(1.0, 1.0)):
    out = np.zeros(shape, np.float32)
    amp, norm = 1.0, 0.0
    for o in range(octaves):
        out += amp * gnoise(shape, (sigma * aniso[0], sigma * aniso[1]), seed + 101 * o, wrap)
        norm += amp * amp
        amp *= gain
        sigma /= 2
    return out / np.sqrt(norm)


def sstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def paper_height(shape, seed, wrap=False):
    """Cold-press tooth: fine pits plus a slower felt-mark undulation."""
    fine = gnoise(shape, 1.5, seed, wrap) - gnoise(shape, 3.4, seed, wrap) * 0.6
    mid = gnoise(shape, 3.6, seed + 1, wrap)
    slow = gnoise(shape, 10.0, seed + 2, wrap)
    h = 0.50 * fine / fine.std() + 0.42 * mid + 0.26 * slow
    return h / h.std()


def save(arr, path):
    mode = "RGBA" if arr.shape[-1] == 4 else "RGB"
    Image.fromarray((np.clip(arr, 0, 1) * 255 + 0.5).astype(np.uint8), mode).save(path, optimize=True)
    print("wrote", path)


# ---------------------------------------------------------------- backgrounds
def paint_paper():
    """Tide's paper tile (paint_paper), laid at 2x like the Tide icon, on its cream gradient."""
    n = 512
    h = paper_height((n, n), 11, wrap=True)
    gy, gx = np.gradient(h)
    shade = 1.0 - 0.050 * np.clip(gx + gy, -2.2, 2.2) - 0.012 * np.clip(h, -2, 2)
    fib = Image.new("L", (n * 2, n * 2), 0)
    d = ImageDraw.Draw(fib)
    r = np.random.default_rng(5)
    for _ in range(46):
        x, y = r.uniform(0, n * 2, 2)
        ang = r.uniform(0, np.pi)
        ln = r.uniform(18, 60)
        bend = r.uniform(-0.5, 0.5)
        pts = [(x + np.cos(ang + bend * t) * ln * t, y + np.sin(ang + bend * t) * ln * t) for t in np.linspace(0, 1, 8)]
        for ox in (-n * 2, 0, n * 2):
            for oy in (-n * 2, 0, n * 2):
                d.line([(px + ox, py + oy) for px, py in pts], fill=int(r.uniform(60, 150)), width=2)
    fib = np.asarray(fib.resize((n, n), Image.LANCZOS), np.float32) / 255
    fib = ndi.gaussian_filter(fib, 0.7, mode="wrap")
    shade = np.clip(shade + 0.035 * fib, 0.80, 1.0)
    shade = np.asarray(Image.fromarray(np.tile(shade, (2, 2))).resize((int(2 * n * TOOTH), int(2 * n * TOOTH)), Image.BICUBIC), np.float32)[:N, :N]
    shade = shade / shade.mean()
    warm = np.stack([shade, shade ** 1.03, shade ** 1.10], -1)          # shadows lean warm
    v = np.linspace(0, 1, N, dtype=np.float32)[:, None, None]
    return np.clip((PAPER_TOP * (1 - v) + PAPER_BOTTOM * v) * warm, 0, 1)


def paint_night():
    v = np.linspace(0, 1, N, dtype=np.float32)[:, None, None]
    bg = NIGHT_TOP * (1 - v) + NIGHT_BOTTOM * v
    # A breath of dither so the gradient does not band at 8 bits.
    bg = bg + (np.random.default_rng(3).random((N, N, 1)).astype(np.float32) - 0.5) / 255
    return np.broadcast_to(bg, (N, N, 3)).copy()


# ---------------------------------------------------------------- the mark
def mask_of(polys, ss=3):
    im = Image.new("L", (N * ss, N * ss), 0)
    d = ImageDraw.Draw(im)
    for p in polys:
        d.polygon([(float(x) * ss, float(y) * ss) for x, y in p], fill=255)
    return np.asarray(im.resize((N, N), Image.LANCZOS), np.float32) / 255


def stroke(paths, width, ss=3):
    im = Image.new("L", (N * ss, N * ss), 0)
    d = ImageDraw.Draw(im)
    for path in paths:
        path = [(float(x) * ss, float(y) * ss) for x, y in path]
        d.line(path, fill=255, width=int(width * ss), joint="curve")
        rad = width * ss / 2
        for px, py in (path[0], path[-1]):
            d.ellipse([px - rad, py - rad, px + rad, py + rad], fill=255)
    return np.asarray(im.resize((N, N), Image.LANCZOS), np.float32) / 255


def quad(a, c, b, n=24):
    a, c, b = (np.array(v, np.float32) for v in (a, c, b))
    t = np.linspace(0, 1, n)[:, None]
    return ((1 - t) ** 2 * a + 2 * (1 - t) * t * c + t * t * b).tolist()


def paint_track(option, seed=0):
    """Returns (transmittance HxWx3, wash coverage HxW) for one option."""
    shapes, creases = track.build(option)
    body = mask_of(track.rings(shapes))
    yy, xx = np.mgrid[0:N, 0:N].astype(np.float32)
    hp = np.clip(paper_height((N, N), 131 + seed), -2.5, 2.5)
    rough = 2.0 * gnoise((N, N), 2.2, 141 + seed) + 0.9 * hp

    # Re-threshold a softened mask so every edge wanders like a brushed one.
    soft = ndi.gaussian_filter(body, 2.2)
    wash = sstep(0.5 - 0.16, 0.5 + 0.16, soft + rough * 0.045) * (soft > 0.08)

    # Light rim, Tide's crest: paper left almost bare along the edges that face
    # the light (above, a little left), as if the first pale wash was never covered there.
    gy, gx = np.gradient(ndi.gaussian_filter(body, 5.0))
    facing = (0.26 * gx + 0.97 * gy) / (np.hypot(gx, gy) + 1e-5)       # 1 where the edge faces the light
    band = body * (1 - sstep(RIM - 1.5, RIM + 1.5, ndi.distance_transform_edt(body > 0.5).astype(np.float32)))
    lit = band * sstep(0.25, 0.70, facing)
    lab, _ = ndi.label(lit > 0.5)                                       # drop stray flecks of rim
    lit = lit * (np.bincount(lab.ravel())[lab] > 400) * (lab > 0)
    rim = sstep(0.36, 0.64, ndi.gaussian_filter(lit, 1.6) + rough * 0.05)

    # Dry-brush streaks: the skin folds between knuckle pads.
    streaks = np.zeros((N, N), np.float32)
    rng = np.random.default_rng(7 + seed)
    for a, c, b in creases:
        streaks = np.maximum(streaks, stroke([quad(a, c, b)], 10) * rng.uniform(0.50, 0.62))
    streaks = np.clip(ndi.gaussian_filter(streaks, 1.4) * (0.82 + 0.3 * gnoise((N, N), 5, 152 + seed)), 0, 1)
    reserve = (1 - 0.97 * rim) * (1 - 0.80 * streaks)

    # Pale jade upper-left to deep viridian lower-right, across the mark's box.
    x0, y0, x1, y1 = (f(v) for f, v in zip((np.min, np.min, np.max, np.max), zip(*[s.bounds for s in shapes])))
    g = np.clip((((xx - x0) / (x1 - x0)) * 0.55 + ((yy - y0) / (y1 - y0)) * 0.75 - 0.22) / 0.85, 0, 1)
    bloom = fbm((N, N), 60, 3, 161 + seed)
    bead = wash * np.clip(1 - ndi.gaussian_filter(wash, 7), 0, 1)
    ab = np.zeros((N, N, 3), np.float32)

    def lay(d, a, gran):
        ab[...] += np.clip(d * (1 + gran * 0.13 * hp) * (1 + 0.16 * bloom), 0, None)[..., None] * a

    lay(wash * reserve * (0.85 + 0.25 * g) + bead * 0.5, A_JADE, 0.4)
    lay(wash * reserve * (0.36 + 0.62 * g) + bead * 0.40, A_EMER, 1.0)
    lay(wash * reserve * (0.02 + 0.40 * g ** 1.5), A_DEEP, 1.0)
    return np.exp(-ab), wash


def over(fg_rgb, alpha, bg):
    return fg_rgb * alpha[..., None] + bg * (1 - alpha[..., None])


def render(option, paper, night):
    t, wash = paint_track(option)
    light = paper * t

    # The wash as a normal-blend layer: over `paper` it reproduces `light`
    # exactly (multiply cannot be stored in a PNG, so un-premultiply it).
    a = np.clip(np.maximum(wash, 1 - t.min(-1)), 0, 1)
    safe = np.maximum(a, 1e-4)[..., None]
    mark_light = np.clip(paper * (t - (1 - a[..., None])) / safe, 0, 1)
    mark_light = np.dstack([mark_light, a])

    # Dark: the same painting, lifted the way Tide's night icon lifts its wave
    # (green and blue pushed, red held), cut out on its wash edge.
    lifted = np.clip(PAPER * t * np.array([0.95, 1.22, 1.16], np.float32), 0, 1)
    mark_dark = np.dstack([lifted, wash])
    shadow = 0.42 * ndi.shift(ndi.gaussian_filter(wash, 16), (12, 0), order=1)
    dark = over(lifted, wash, night * (1 - shadow[..., None]))

    p = f"{OUT}/opt{option}"
    save(light, f"{p}-light-1024.png")
    save(dark, f"{p}-dark-1024.png")
    save(mark_light, f"{p}-mark-light.png")
    save(mark_dark, f"{p}-mark-dark.png")
    svg, nseg = track.outline_svg(track.build(option)[0])
    open(f"{p}-mark.svg", "w").write(svg)
    print("wrote", f"{p}-mark.svg", f"({nseg} curves)")


if __name__ == "__main__":
    opts = [int(a) for a in sys.argv[2:]] or list(track.OPTIONS)
    paper, night = paint_paper(), paint_night()
    save(paper, f"{OUT}/paper-light-1024.png")
    save(night, f"{OUT}/bg-dark-1024.png")
    for o in opts:
        render(o, paper, night)
