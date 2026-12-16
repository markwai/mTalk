"""Velo track geometry: three-toed theropod footprints as flat silhouettes.

Each option is built from anatomy (knuckle pads on a toe axis, a claw, a heel
pad), unioned and lightly filleted with shapely, then placed in the 1024 icon
space. `outline_svg()` fits cubic Béziers to the result for the flat mark.

Run (flat preview only):
  uv run --python 3.11 --with numpy --with pillow --with shapely track.py <out-dir>
"""
import math
import sys
import numpy as np
from shapely import affinity
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

ICON = 1024
MARK_FLAT = "#04281B"


def _rot(v, deg):
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return np.array([v[0] * c - v[1] * s, v[0] * s + v[1] * c])


def claw(base, direction, length, half, hook=0.0, n=24):
    """A short horn: straight-ish outer edge, tapering to a point, bent by `hook`."""
    d = np.array(direction, float)
    d /= np.linalg.norm(d)
    nrm = np.array([-d[1], d[0]])
    b = np.array(base, float)
    tip = b + d * length + nrm * hook * length
    ctrl_l = b + nrm * half * 0.95 + d * length * 0.55 + nrm * hook * length * 0.25
    ctrl_r = b - nrm * half * 0.95 + d * length * 0.55 + nrm * hook * length * 0.25
    t = np.linspace(0, 1, n)[:, None]
    left = (1 - t) ** 2 * (b + nrm * half) + 2 * (1 - t) * t * ctrl_l + t * t * tip
    right = (1 - t) ** 2 * (b - nrm * half) + 2 * (1 - t) * t * ctrl_r + t * t * tip
    return Polygon(np.vstack([left, right[::-1][1:]]))


def toe(base, angle, pads, claw_len, core=0.88, claw_half=0.45, hook=0.0, claw_gap=0.0):
    """One digit. `pads` is [(distance along axis, radius)], nearest first.

    Pads overlap along a slightly narrower core, so the outline pinches a
    little at each knuckle; the claw is a clearly narrower horn on a blunt toe
    end (a toe that tapers all the way to its point reads as a leaf).
    Returns (toe, claw, creases). A crease is the (start, control, end) of the
    skin fold between two pads, for the painter. With `claw_gap` the claw sits
    clear of the toe, as a separate mark.
    """
    d = _rot((0.0, 1.0), -angle)          # angle is clockwise from straight ahead
    nrm = np.array([-d[1], d[0]])
    b = np.array(base, float)
    parts, creases = [], []
    for i, (dist, r) in enumerate(pads):
        parts.append(Point(*(b + d * dist)).buffer(r, 48))
        if i:
            pd, pr = pads[i - 1]
            parts.append(LineString([b + d * pd, b + d * dist]).buffer(min(pr, r) * core, 24))
            mid = b + d * ((pd + pr + dist - r) / 2)
            half = min(pr, r) * core * 0.78
            creases.append((mid - nrm * half, mid + d * half * 0.34, mid + nrm * half))
    last_d, last_r = pads[-1]
    start = last_d + (last_r + claw_gap if claw_gap else last_r * 0.45)
    c = claw(b + d * start, d, claw_len, last_r * claw_half, hook)
    # A wide closing turns the pinch between pads into a shallow, even scallop.
    return fillet(unary_union(parts), 0.09), c, creases


def fillet(g, r):
    """Round the concave corners where shapes meet, leaving convex ones alone."""
    return g.buffer(r, 32).buffer(-r, 32)


# ------------------------------------------------------------------ options
# Local space: unit = track length, origin at the back of the heel, +y toward
# the middle toe. Angles are degrees clockwise from straight ahead.
# Each option returns (separate shapes, creases, placement).

def opt1():
    """Fossil track: one connected silhouette, upright, symmetric."""
    heel = Point(0.0, 0.12).buffer(0.12, 64)
    t3, c3, k3 = toe((0.0, 0.20), 0, [(0.10, 0.098), (0.30, 0.098), (0.49, 0.092)], 0.15)
    t2, c2, k2 = toe((-0.03, 0.16), -37, [(0.13, 0.092), (0.31, 0.090), (0.46, 0.084)], 0.125, hook=-0.16)
    t4, c4, k4 = toe((0.03, 0.16), 37, [(0.13, 0.092), (0.31, 0.090), (0.46, 0.084)], 0.125, hook=0.16)
    palm = fillet(unary_union([heel, t2, t4]), 0.06)  # ease the heel into the side toes
    g = unary_union([palm, t3, c3, c2, c4])
    return [fillet(g, 0.02)], k3[1:] + k2[1:] + k4[1:], dict(tilt=0, height=0.70)


def opt2():
    """Pad print: toes lifted clear of the heel pad, the way a firm-ground track presses."""
    heel = affinity.scale(Point(0.0, 0.125).buffer(0.125, 64), 1.16, 1.0)
    t3, c3, k3 = toe((0.0, 0.300), 0, [(0.07, 0.098), (0.27, 0.098), (0.46, 0.092)], 0.15)
    t2, c2, k2 = toe((-0.142, 0.245), -37, [(0.07, 0.092), (0.25, 0.090), (0.40, 0.084)], 0.125, hook=-0.16)
    t4, c4, k4 = toe((0.142, 0.245), 37, [(0.07, 0.092), (0.25, 0.090), (0.40, 0.084)], 0.125, hook=0.16)
    parts = [fillet(unary_union(p), 0.014) for p in ([heel], [t3, c3], [t2, c2], [t4, c4])]
    return parts, k3 + k2 + k4, dict(tilt=0, height=0.70)


def opt3():
    """Stride: a left-foot track mid-step. Outer toe longer, heel offset, tilted."""
    heel = Point(0.03, 0.115).buffer(0.115, 64)
    t3, c3, k3 = toe((0.0, 0.20), 0, [(0.10, 0.098), (0.30, 0.098), (0.49, 0.092)], 0.15, hook=-0.08)
    t2, c2, k2 = toe((-0.035, 0.19), -32, [(0.13, 0.092), (0.30, 0.090), (0.43, 0.084)], 0.125, hook=-0.18)
    t4, c4, k4 = toe((0.035, 0.15), 37, [(0.13, 0.090), (0.30, 0.090), (0.455, 0.086), (0.585, 0.078)], 0.115, hook=0.16)
    palm = fillet(unary_union([heel, t2]), 0.07)      # ease the heel into the inner toe
    g = unary_union([palm, c2, t3, c3, t4, c4])
    return [fillet(g, 0.02)], k3[1:] + k2[1:] + k4[1:], dict(tilt=11, height=0.71)


OPTIONS = {1: opt1, 2: opt2, 3: opt3}
NAMES = {1: "Fossil track", 2: "Pad print", 3: "Stride"}


def build(n, cx=0.5, cy=0.5):
    """Local track space -> 1024 icon space (y down), centred on its bounding box.

    Returns (shapes, creases); positive tilt leans the track to the right.
    """
    parts, creases, kw = OPTIONS[n]()
    t = math.radians(kw["tilt"])

    def mat(s, ox, oy):
        return [s * math.cos(t), s * math.sin(t), s * math.sin(t), -s * math.cos(t), ox, oy]

    minx, miny, maxx, maxy = affinity.affine_transform(unary_union(parts), mat(1, 0, 0)).bounds
    s = kw["height"] * ICON / (maxy - miny)
    m = mat(s, cx * ICON - s * (minx + maxx) / 2, cy * ICON - s * (miny + maxy) / 2)
    shapes = [affinity.affine_transform(p, m) for p in parts]
    pt = lambda p: (m[0] * p[0] + m[1] * p[1] + m[4], m[2] * p[0] + m[3] * p[1] + m[5])
    return shapes, [tuple(pt(p) for p in c) for c in creases]


def rings(parts):
    out = []
    for p in parts:
        for q in getattr(p, "geoms", [p]):
            out.append(np.asarray(q.exterior.coords)[:-1])
    return out


# ------------------------------------------------------------- Bézier fitting
def _fit_span(pts, t0, t1):
    """Least-squares cubic through pts[0]..pts[-1] with fixed end tangents."""
    p0, p3 = pts[0], pts[-1]
    d = np.r_[0, np.cumsum(np.linalg.norm(np.diff(pts, axis=0), axis=1))]
    chord = d[-1]
    if len(pts) < 3 or chord < 1e-6:
        return p0, p0 + t0 * chord / 3, p3 + t1 * chord / 3, p3
    u = d / chord
    b0, b1, b2, b3 = (1 - u) ** 3, 3 * (1 - u) ** 2 * u, 3 * (1 - u) * u * u, u ** 3
    a1, a2 = b1[:, None] * t0, b2[:, None] * t1
    rhs = pts - (b0 + b1)[:, None] * p0 - (b2 + b3)[:, None] * p3
    c = np.array([[np.sum(a1 * a1), np.sum(a1 * a2)], [np.sum(a1 * a2), np.sum(a2 * a2)]])
    x = np.array([np.sum(a1 * rhs), np.sum(a2 * rhs)])
    det = np.linalg.det(c)
    al = np.linalg.solve(c, x) if abs(det) > 1e-9 else np.array([chord / 3, chord / 3])
    if al[0] < chord * 0.02 or al[1] < chord * 0.02 or al.max() > chord * 1.5:
        al = np.array([chord / 3, chord / 3])
    return p0, p0 + t0 * al[0], p3 + t1 * al[1], p3


def _bez(seg, n=24):
    t = np.linspace(0, 1, n)[:, None]
    p0, p1, p2, p3 = seg
    return (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3


def fit_ring(ring, tol=0.6, corner_deg=38):
    """Closed dense polyline -> list of cubic segments. Sharp turns stay sharp."""
    ring = np.asarray(ring, float)
    # Resample evenly so tangents and corner tests are stable.
    closed = np.vstack([ring, ring[:1]])
    d = np.r_[0, np.cumsum(np.linalg.norm(np.diff(closed, axis=0), axis=1))]
    n = max(64, int(d[-1] / 1.5))
    s = np.linspace(0, d[-1], n, endpoint=False)
    pts = np.c_[np.interp(s, d, closed[:, 0]), np.interp(s, d, closed[:, 1])]
    k = 3
    fwd = np.roll(pts, -k, 0) - pts
    back = pts - np.roll(pts, k, 0)
    ang = np.degrees(np.arccos(np.clip(np.sum(fwd * back, 1) / (np.linalg.norm(fwd, axis=1) * np.linalg.norm(back, axis=1) + 1e-9), -1, 1)))
    corners = [i for i in range(n) if ang[i] > corner_deg and ang[i] == ang[np.arange(i - 4, i + 5) % n].max()]
    if not corners:
        corners = [0]
    segs = []

    def tangent(i, sign, corner):
        j = (i + sign * k) % n
        if corner:
            v = pts[j] - pts[i]
        else:
            v = (pts[(i + k) % n] - pts[(i - k) % n]) * sign
        return v / (np.linalg.norm(v) + 1e-9)

    def recurse(i0, i1, c0, c1):
        idx = np.arange(i0, i1 + 1) % n
        span = pts[idx]
        seg = _fit_span(span, tangent(i0 % n, 1, c0), tangent(i1 % n, -1, c1))
        curve = _bez(seg, 60)
        err = np.sqrt(((span[:, None, :] - curve[None]) ** 2).sum(-1)).min(1)
        if err.max() <= tol or i1 - i0 < 6:
            segs.append(seg)
            return
        mid = i0 + int(np.argmax(err))
        mid = min(max(mid, i0 + 3), i1 - 3)
        recurse(i0, mid, c0, False)
        recurse(mid, i1, False, c1)

    cs = corners + [corners[0] + n]
    for a, b in zip(cs[:-1], cs[1:]):
        recurse(a, b, a % n in corners, b % n in corners)
    return segs


def outline_svg(parts, fill=MARK_FLAT):
    d = []
    for ring in rings(parts):
        segs = fit_ring(ring)
        d.append("M%.1f,%.1f" % tuple(segs[0][0]))
        for _, p1, p2, p3 in segs:
            d.append("C%.1f,%.1f %.1f,%.1f %.1f,%.1f" % (*p1, *p2, *p3))
        d.append("Z")
    path = " ".join(d)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {ICON} {ICON}">'
            f'<path fill="{fill}" d="{path}"/></svg>\n'), sum(len(fit_ring(r)) for r in rings(parts))


def svg_polys(parts):
    """The fitted outline flattened back to polygons, to check the SVG itself."""
    return [np.vstack([_bez(s, 16)[:-1] for s in fit_ring(r)]) for r in rings(parts)]


def raster(polys, size=ICON, ss=4):
    from PIL import Image, ImageDraw
    im = Image.new("L", (ICON * ss, ICON * ss), 0)
    d = ImageDraw.Draw(im)
    for p in polys:
        d.polygon([(float(x) * ss, float(y) * ss) for x, y in p], fill=255)
    return im.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    from PIL import Image
    out = sys.argv[1] if len(sys.argv) > 1 else "."
    only = [int(a) for a in sys.argv[2:]] or list(OPTIONS)
    W = 400
    sheet = Image.new("RGB", (len(only) * (W + 150), W + 20), "#888")
    for i, n in enumerate(only):
        parts, _ = build(n)
        b = unary_union(parts).bounds
        print(f"opt{n}: bbox w={(b[2]-b[0])/ICON:.2f} h={(b[3]-b[1])/ICON:.2f}")
        m = raster(svg_polys(parts))
        bg, fg = "#F1E8D5", "#0B6B4B"
        x0 = i * (W + 150) + 10

        def tile(s):
            t = Image.new("RGB", (s, s), bg)
            t.paste(Image.new("RGB", (s, s), fg), mask=m.resize((s, s), Image.LANCZOS))
            return t
        sheet.paste(tile(W), (x0, 10))
        sheet.paste(tile(64), (x0 + W + 8, 10))
        sheet.paste(tile(32), (x0 + W + 80, 10))
        sheet.paste(tile(16), (x0 + W + 118, 10))
        sheet.paste(tile(32).resize((128, 128), Image.NEAREST), (x0 + W + 8, 90))
        sheet.paste(tile(16).resize((128, 128), Image.NEAREST), (x0 + W + 8, 230))
    sheet.save(f"{out}/_flat.png")
