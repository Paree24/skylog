"""Printable monthly sky maps (PDF) for a location and a year.

For every month (night of the 15th):
  front page  - all-sky maps at three chosen hours, targets marked, moon calendar, legend
  back page   - target lists for the naked eye, binoculars and a telescope, each with a
                light-pollution indicator: the brightest sky (Bortle class) under which
                the target is still visible with that optics at its best hour.
Printed double-sided, each month is one sheet. A cover sheet (2 pages) comes first.
"""
import calendar
import math
from datetime import date, datetime, timedelta, timezone

from .astro import (BORTLE_LABEL, BORTLE_NELM, D2R, PRACTICAL_MARGIN, _ecl_to_eq, airmass, catalog, julian_date,
                    limiting_magnitude, lst_deg, moon_phase, moon_position, planet_positions,
                    radec_to_altaz, sun_position)
from .paths import FONTS
from .pdf import Document
from .stats import (DEFAULT_APERTURE, dso_size_penalty, k_ext, max_bortle_for, optics_gain)
from .visibility import dso_max_bortle

PAPER = {"a4": (841.89, 595.28), "letter": (792.0, 612.0)}      # landscape, points
OPTICS = ("naked-eye", "binoculars", "telescope")
OPTICS_NAME = {"naked-eye": "Naked eye", "binoculars": "Binoculars", "telescope": "Telescope"}
INK = {"naked-eye": "#c2410c", "binoculars": "#1d4ed8", "telescope": "#7e22ce"}
BORTLE_INK = {1: "#111827", 2: "#4b5563", 3: "#1d4ed8", 4: "#15803d", 5: "#ca8a04",
              6: "#ea580c", 7: "#dc2626", 8: "#db2777", 9: "#a21caf"}
TYPE_SHORT = {"oc": "Open cluster", "gc": "Globular", "s": "Galaxy", "e": "Galaxy", "i": "Galaxy",
              "sd": "Galaxy", "sfr": "Nebula", "en": "Nebula", "rn": "Nebula", "pn": "Planetary neb.",
              "snr": "SN remnant", "pos": "Star cloud"}
MIN_ALT = 15.0          # "well placed": high enough to see through less air
GLOW_ALT = 20.0         # below this elevation horizon glow (city lights, haze) hides faint objects
PLANET_MIN_ALT = 8.0    # planets are bright enough to catch low
STAR_TARGET_MAG = 1.6   # first-magnitude stars are naked-eye targets
DARK_SUN_ALT = -18.0
DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]

TEXT = "#111827"
SOFT = "#4b5563"
FAINT = "#9ca3af"
RULE = "#d1d5db"


# ------------------------------------------------------------------ options

def normalize(opts):
    o = dict(opts or {})
    hours = [int(h) % 24 for h in (o.get("hours") or [20, 22, 0])][:3]
    while len(hours) < 3:
        hours.append((hours[-1] + 2) % 24 if hours else 20)
    hours = sorted(set(hours), key=lambda h: (h - 12) % 24)
    while len(hours) < 3:   # duplicates were given: fill with the next free even hours
        cand = next(h for h in range(18, 30) if h % 24 not in hours)
        hours = sorted(hours + [cand % 24], key=lambda h: (h - 12) % 24)
    months = sorted({int(m) for m in (o.get("months") or range(1, 13)) if 1 <= int(m) <= 12}) or list(range(1, 13))
    ap = o.get("aperture") or {}
    mark = o.get("mark") or {}
    return {
        "year": max(1900, min(2100, int(o.get("year") or date.today().year))),
        "months": months,
        "lat": max(-89.9, min(89.9, float(o.get("lat", 0.0)))),
        "lon": ((float(o.get("lon", 0.0)) + 180) % 360) - 180,
        "tz": float(o.get("tz", 0.0)),
        "place": str(o.get("place") or "").strip()[:80],
        "hours": hours,
        "bortle": max(1, min(9, int(o.get("bortle") or 5))),
        "aperture": {"binoculars": max(10.0, min(200.0, float(ap.get("binoculars") or DEFAULT_APERTURE["binoculars"]))),
                     "telescope": max(30.0, min(2000.0, float(ap.get("telescope") or 200.0)))},
        "mark": {k: bool(mark.get(k, True)) for k in OPTICS},
        "paper": o.get("paper") if o.get("paper") in PAPER else "a4",
    }


def gains(o):
    return {k: (0.0 if k == "naked-eye" else optics_gain({"optics": k, "aperture_mm": o["aperture"][k]}))
            for k in OPTICS}


# ------------------------------------------------------------------ time helpers

def local_to_utc(d: date, hour: int, minute: int, tz: float):
    """Clock time on the *night* of d (hours before noon belong to the next morning)."""
    base = datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc)
    mins = ((hour - 12) % 24) * 60 + minute
    return base + timedelta(minutes=mins) - timedelta(hours=tz)


def clock(utc, tz):
    return (utc + timedelta(hours=tz)).strftime("%H:%M")


def hour_label(h):
    return f"{h:02d}:00"


def direction(az):
    return DIRS[int(((az % 360) + 22.5) // 45) % 8]


def sun_alt_at(utc, lat, lon):
    jd = julian_date(utc)
    _, ra, dec = sun_position(jd)
    return radec_to_altaz(ra, dec, lat, lst_deg(jd, lon))[0]


def sun_times(d, o):
    """Sunset, start of full darkness, end of darkness, sunrise for the night of d (local clock)."""
    lat, lon, tz = o["lat"], o["lon"], o["tz"]
    start = local_to_utc(d, 12, 0, tz)
    prev = None
    ev = {}
    for k in range(0, 24 * 60 + 1, 4):
        t = start + timedelta(minutes=k)
        a = sun_alt_at(t, lat, lon)
        if prev is not None:
            for name, lvl, down in (("sunset", -0.833, True), ("dark", DARK_SUN_ALT, True),
                                    ("dawn", DARK_SUN_ALT, False), ("sunrise", -0.833, False)):
                if name in ev:
                    continue
                if down and prev >= lvl > a or not down and prev < lvl <= a:
                    ev[name] = clock(t, tz)
        prev = a
    return ev


# ------------------------------------------------------------------ the month

class Lookup:
    def __init__(self):
        cat = catalog()
        self.stars = {s["hip"]: s for s in cat["stars"]}


def month_plan(o, month, seen=frozenset()):
    lat, lon, tz, b = o["lat"], o["lon"], o["tz"], o["bortle"]
    d = date(o["year"], month, 15)
    g = gains(o)
    cat = catalog()
    lk = Lookup()

    hours = []
    for h in o["hours"]:
        utc = local_to_utc(d, h, 0, tz)
        jd = julian_date(utc)
        lst = lst_deg(jd, lon)
        _, sra, sdec = sun_position(jd)
        s_alt = radec_to_altaz(sra, sdec, lat, lst)[0]
        hours.append({"hour": h, "utc": utc, "jd": jd, "lst": lst, "sun_alt": s_alt,
                      "date": (utc + timedelta(hours=tz)).date(),
                      "limit": limiting_magnitude(b, s_alt, -90, 0) - PRACTICAL_MARGIN,
                      "planets": planet_positions(jd)})

    def altaz(ra, dec, hi):
        return radec_to_altaz(ra, dec, lat, hours[hi]["lst"])

    # ---- candidates: (key, name, short, type, con, mag, penalty, positions per hour, min_alt, optics allowed)
    cands = []
    for i_p, p in enumerate(hours[0]["planets"]):
        pos = [altaz(hh["planets"][i_p]["ra"], hh["planets"][i_p]["dec"], k) for k, hh in enumerate(hours)]
        mags = [hh["planets"][i_p]["mag"] for hh in hours]
        cands.append({"key": f"planet:{p['name'].lower()}", "name": p["name"], "short": p["name"], "type": "Planet",
                      "con": "", "mag": round(sum(mags) / len(mags), 1), "pen": 0.0, "pos": pos,
                      "min_alt": PLANET_MIN_ALT, "planet": True})
    for s in cat["stars"]:
        if s["name"] and s["mag"] <= STAR_TARGET_MAG:
            cands.append({"key": f"star:{s['hip']}", "name": s["name"], "short": s["name"], "type": "Star",
                          "con": s["con"], "mag": s["mag"], "pen": 0.0,
                          "pos": [altaz(s["ra"], s["dec"], k) for k in range(len(hours))],
                          "min_alt": MIN_ALT, "only": ("naked-eye",)})
    for x in cat["dsos"]:
        nm = (x["name"] or "").split(" (")[0]
        if not nm or nm == x["id"] or len(nm) > 20:
            nm = x["id"]                       # short labels keep the map readable
        full = f"{x['id']} {x['name']}" if x["name"] and x["name"] != x["id"] else x["desig"].replace(" · ", " / ")
        cands.append({"key": f"dso:{x['id']}", "name": full, "short": x["id"], "eye_label": nm,
                      "type": TYPE_SHORT.get(x["type"], x["kind"]), "con": x["con"], "mag": x["mag"],
                      "pen": dso_size_penalty(x["size"]), "size": x["size"], "dso": x,
                      "pos": [altaz(x["ra"], x["dec"], k) for k in range(len(hours))], "min_alt": MIN_ALT})

    targets, stretch = [], []
    for c in cands:
        best_by = {}
        for opt in c.get("only", OPTICS):
            best = None
            for k, ((alt, az), hh) in enumerate(zip(c["pos"], hours)):
                if alt < c["min_alt"]:
                    continue
                if c.get("dso"):     # fuzzy objects: surface brightness against the sky glow
                    mb = dso_max_bortle(c["dso"], alt, hh["sun_alt"], -90, 0, opt,
                                        None if opt == "naked-eye" else o["aperture"][opt])
                else:
                    mb = max_bortle_for([(c["mag"], alt, c["pen"])], 1, hh["sun_alt"], -90, 0, g[opt], practical=True)
                if mb is None:
                    continue
                if best is None or (mb, alt) > (best[0], best[1]):
                    best = (mb, alt, az, k)
            if best:
                best_by[opt] = best
        chosen = next((opt for opt in c.get("only", OPTICS) if opt in best_by and best_by[opt][0] >= b), None)
        if chosen:
            mb, alt, az, k = best_by[chosen]
            targets.append(dict(c, optics=chosen, max_bortle=mb, best_alt=alt, best_az=az, best_hour=k,
                                seen=c["key"] in seen,
                                eff=c["mag"] + k_ext(b) * (airmass(alt) - 1) + c["pen"]))
        elif best_by and not c.get("planet"):
            opt = max(best_by, key=lambda x: best_by[x][0])
            stretch.append(dict(c, optics=opt, max_bortle=best_by[opt][0]))

    # planets first, then deep-sky showpieces, then bright stars; easiest (longest Bortle bar) first
    order = {"Planet": 0, "Star": 2}
    targets.sort(key=lambda t: (OPTICS.index(t["optics"]), order.get(t["type"], 1), -t["max_bortle"], t["eff"]))
    stretch.sort(key=lambda t: (-t["max_bortle"], t["mag"]))

    # ---- constellations that are well placed and recognisable under this sky
    cons = []
    for c in cat["constellations"]:
        best = None
        for k, hh in enumerate(hours):
            calt, caz = altaz(c["ra"], c["dec"], k)
            if calt < 25:
                continue
            comps = []
            for hip in c["members"]:
                s = lk.stars.get(hip)
                if s:
                    comps.append((s["mag"], altaz(s["ra"], s["dec"], k)[0], 0.0))
            if not comps:
                continue
            mb = max_bortle_for(comps, max(1, math.ceil(len(comps) / 2)), hh["sun_alt"], -90, 0, 0.0, practical=True)
            if mb and mb >= b and (best is None or calt > best[0]):
                best = (calt, k)
        if best:
            cons.append({"id": c["id"], "name": c["name"], "rank": c["rank"], "alt": best[0],
                         "seen": f"constellation:{c['id']}" in seen})
    cons.sort(key=lambda c: (c["rank"], c["name"]))

    # ---- moon: how much moonlight falls in the chosen hours, night by night
    ndays = calendar.monthrange(o["year"], month)[1]
    moon_days, prev_el = [], None
    new_moons, full_moons = [], []
    for day in range(1, ndays + 1):
        dd = date(o["year"], month, day)
        score = 0.0
        for h in o["hours"]:
            utc = local_to_utc(dd, h, 0, tz)
            jd = julian_date(utc)
            _, mra, mdec = moon_position(jd)
            malt = radec_to_altaz(mra, mdec, lat, lst_deg(jd, lon))[0]
            illum = moon_phase(jd)[0]
            if malt > 0:
                score = max(score, illum * min(1.0, (malt + 5) / 25))
        noon = julian_date(datetime(dd.year, dd.month, dd.day, 12, tzinfo=timezone.utc) - timedelta(hours=tz))
        moon_days.append({"day": day, "score": score, "illum": moon_phase(noon)[0]})
    # exact-ish new / full moon dates (local), scanning 6-hourly across the month
    t0 = datetime(o["year"], month, 1, tzinfo=timezone.utc) - timedelta(hours=tz)
    t1 = t0 + timedelta(days=ndays)
    t = t0
    while t < t1:
        el = moon_phase(julian_date(t))[1]
        if prev_el is not None:
            if prev_el > 300 and el < 60:
                new_moons.append((t + timedelta(hours=tz)).day)
            elif prev_el < 180 <= el:
                full_moons.append((t + timedelta(hours=tz)).day)
        prev_el = el
        t += timedelta(hours=6)

    # ---- what each map needs
    maps = []
    mag_lim = max(4.5, min(6.0, BORTLE_NELM[b]))
    for k, hh in enumerate(hours):
        stars = []
        for s in cat["stars"]:
            if s["mag"] > mag_lim:
                continue
            alt, az = altaz(s["ra"], s["dec"], k)
            if alt > -2:
                stars.append((alt, az, s["mag"], s["name"], s["hip"]))
        lines = []
        for c in cat["constellations"]:
            for seg in c["lines"]:
                pts = [altaz(ra, dec, k) for ra, dec, _m in seg]
                for (a1, z1), (a2, z2) in zip(pts, pts[1:]):
                    if a1 > -12 and a2 > -12:
                        lines.append((a1, z1, a2, z2))
        labels = []
        for c in cat["constellations"]:
            calt, caz = altaz(c["ra"], c["dec"], k)
            if calt > 4:
                labels.append((calt, caz, c["name"], c["rank"]))
        ecl = []
        eps = 23.4393 * D2R
        for lam in range(0, 361, 4):
            ra, dec = _ecl_to_eq(lam * D2R, 0.0, eps)
            ecl.append(altaz(ra, dec, k))
        planets = []
        for p in hh["planets"]:
            alt, az = altaz(p["ra"], p["dec"], k)
            if alt > -1:
                planets.append({"name": p["name"], "alt": alt, "az": az, "mag": p["mag"], "key": f"planet:{p['name'].lower()}"})
        maps.append({"stars": stars, "lines": lines, "cons": labels, "ecliptic": ecl, "planets": planets})

    return {
        "month": month, "date": d, "hours": hours, "targets": targets, "stretch": stretch,
        "constellations": cons, "moon_days": moon_days, "new_moons": new_moons, "full_moons": full_moons,
        "sun": sun_times(d, o), "maps": maps, "mag_lim": mag_lim,
    }


# ------------------------------------------------------------------ drawing helpers

class Placer:
    """Collision-free label placement inside a circle (simple spatial hash)."""
    CELL = 12

    def __init__(self, cx, cy, R):
        self.cx, self.cy, self.R = cx, cy, R
        self.grid = {}

    def _cells(self, b):
        x0, y0, w, h = b
        for gx in range(int(x0 // self.CELL), int((x0 + w) // self.CELL) + 1):
            for gy in range(int(y0 // self.CELL), int((y0 + h) // self.CELL) + 1):
                yield gx, gy

    def add(self, b):
        for c in self._cells(b):
            self.grid.setdefault(c, []).append(b)

    def hit(self, b):
        for c in self._cells(b):
            for o in self.grid.get(c, ()):
                if b[0] < o[0] + o[2] and b[0] + b[2] > o[0] and b[1] < o[1] + o[3] and b[1] + b[3] > o[1]:
                    return True
        return False

    def inside(self, b, pad=1.5):
        for x, y in ((b[0], b[1]), (b[0] + b[2], b[1]), (b[0], b[1] + b[3]), (b[0] + b[2], b[1] + b[3])):
            if math.hypot(x - self.cx, y - self.cy) > self.R - pad:
                return False
        return True

    def place(self, x, y, w, size, gap=2.0, centered=False):
        """Try spots around (x, y); returns the baseline position or None."""
        asc, desc = size * 0.74, size * 0.24
        h = asc + desc
        if centered:
            spots = [(x - w / 2, y + asc / 2), (x - w / 2, y + asc / 2 - h), (x - w / 2, y + asc / 2 + h),
                     (x - w / 2 + w / 3, y + asc / 2), (x - w / 2 - w / 3, y + asc / 2)]
        else:
            spots = [(x + gap, y + asc / 2 - 0.5), (x - gap - w, y + asc / 2 - 0.5),
                     (x - w / 2, y - gap - desc), (x - w / 2, y + gap + asc),
                     (x + gap * 0.7, y - gap * 0.7 - desc), (x + gap * 0.7, y + gap * 0.7 + asc),
                     (x - gap * 0.7 - w, y - gap * 0.7 - desc), (x - gap * 0.7 - w, y + gap * 0.7 + asc)]
        for bx, by in spots:
            box = (bx - 0.6, by - asc - 0.4, w + 1.2, h + 0.8)
            if self.inside(box) and not self.hit(box):
                self.add(box)
                return bx, by
        return None


def draw_bortle_bar(pg, x, y, mb, chosen, cell=4.6, gap=0.9):
    """9 cells, coloured up to the brightest sky (Bortle class) the target survives; tick = your sky."""
    for i in range(1, 10):
        cx = x + (i - 1) * (cell + gap)
        if mb and i <= mb:
            pg.rect(cx, y, cell, cell, fill=BORTLE_INK[i])
        else:
            pg.rect(cx, y, cell, cell, stroke=RULE, width=0.5)
    tx = x + (chosen - 1) * (cell + gap) + cell / 2
    pg.polyline([(tx - 1.6, y + cell + 2.6), (tx + 1.6, y + cell + 2.6), (tx, y + cell + 0.9)], None, fill=TEXT)
    return 9 * (cell + gap)


def tint(hex_color, k):
    """Mix a colour with white (k = share of white): a print-friendly stand-in for transparency."""
    c = hex_color.lstrip("#")
    rgb = [int(c[i:i + 2], 16) for i in (0, 2, 4)]
    return "#" + "".join(f"{round(v + (255 - v) * k):02x}" for v in rgb)


def marker(pg, optics, x, y, s=1.0, width=0.9, ink=None):
    ink = ink or INK[optics]
    if optics == "naked-eye":
        pg.circle(x, y, 3.6 * s, stroke=ink, width=width)
    elif optics == "binoculars":
        r = 3.3 * s
        pg.polyline([(x - r, y - r), (x + r, y - r), (x + r, y + r), (x - r, y + r)], ink, width, close=True)
    else:
        r = 4.3 * s
        pg.polyline([(x, y - r), (x + r, y), (x, y + r), (x - r, y)], ink, width, close=True)


def tick(pg, x, y, size=5, ink="#15803d"):
    pg.polyline([(x, y - size * 0.45), (x + size * 0.35, y - size * 0.1), (x + size, y - size * 0.85)],
                ink, size * 0.2)


STAR_SCALE = 0.8   # overall size of star dots on the printed maps


def star_r(mag, scale=1.0):
    return max(0.32, 2.5 - 0.34 * (mag + 1.0)) * scale * STAR_SCALE


PLANET_INK = {"Mercury": "#78716c", "Venus": "#ca8a04", "Mars": "#dc2626", "Jupiter": "#b45309",
              "Saturn": "#a16207", "Uranus": "#0e7490", "Neptune": "#1d4ed8"}


def draw_map(pg, cx, cy, R, mp, targets, hour_idx, o):
    def proj(alt, az):
        r = R * math.tan((90 - alt) * D2R / 2)
        return cx - r * math.sin(az * D2R), cy - r * math.cos(az * D2R)

    sc = R / 120.0
    ds, ms, fs = sc ** 0.6, sc ** 0.55, sc ** 0.3     # dots, markers and text grow more slowly than the map
    pg.circle(cx, cy, R, fill="#f5f7fb")
    # the band from the horizon up to GLOW_ALT elevation, where horizon glow hides faint objects, is shaded
    r30 = R * math.tan((90 - GLOW_ALT) * D2R / 2)
    pg.annulus(cx, cy, r30, R, "#e4e7ee")
    pg.save()
    pg.clip_circle(cx, cy, R)
    # constellation figures
    segs = []
    for a1, z1, a2, z2 in mp["lines"]:
        x1, y1 = proj(a1, z1)
        x2, y2 = proj(a2, z2)
        segs.append((x1, y1, x2, y2))
    pg.lines(segs, "#6b7489", 0.62 * sc ** 0.5)
    # ecliptic
    pts = [proj(a, z) for a, z in mp["ecliptic"]]
    run, ecl_segs = [], []
    for (a, _), p in zip(mp["ecliptic"], pts):
        if a > -20:
            run.append(p)
        elif run:
            ecl_segs.append(run)
            run = []
    if run:
        ecl_segs.append(run)
    for r in ecl_segs:
        pg.polyline(r, "#e3a857", 0.5 * sc ** 0.5, dash=(3, 2))
    # stars (one path per brightness band keeps the file small)
    dots = [(proj(a, z), mag, name, hip) for a, z, mag, name, hip in mp["stars"] if a > -1]
    # the GLOW_ALT elevation circle itself
    pg.ops.append("1 J")
    pg.circle(cx, cy, r30, stroke="#7b8496", width=0.9 * sc ** 0.4, dash=(0.01, 2.8 * sc ** 0.4))
    pg.ops.append("0 J")
    pg.dots([(x, y, star_r(m, ds * 1.15)) for (x, y), m, _n, _h in dots], "#05070d")
    pg.restore()

    placer = Placer(cx, cy, R)
    # label the band (between the GLOW_ALT circle and the horizon) at the four diagonals
    fs30 = 5.4 * fs
    lab_txt = f"{GLOW_ALT:.0f}° ELEVATION"
    mid = (r30 + R) / 2
    lab30 = [(cx + mid * math.sin(a * D2R), cy + mid * math.cos(a * D2R)) for a in (45, 135, 225, 315)]
    for x, y in lab30:
        w = pg.text_width(lab_txt, "bold", fs30, spacing=0.4)
        placer.add((x - w / 2 - 1, y - fs30 * 0.5, w + 2, fs30 * 1.1))
    for (x, y), m, _n, _h in dots:
        r = star_r(m, ds * 1.15)
        if r > 1.3 * ds:
            placer.add((x - r, y - r, 2 * r, 2 * r))

    # planets
    for p in mp["planets"]:
        if p["alt"] <= 0:
            continue
        x, y = proj(p["alt"], p["az"])
        r = max(1.6, 2.7 - 0.25 * (p["mag"] + 2)) * ds
        pg.circle(x, y, r, fill=PLANET_INK[p["name"]], stroke="#ffffff", width=0.5)
        placer.add((x - r, y - r, 2 * r, 2 * r))

    # target markers
    labels = []
    for t in targets:
        if not o["mark"][t["optics"]]:
            continue
        alt, az = t["pos"][hour_idx]
        if alt <= 0:
            continue
        x, y = proj(alt, az)
        # targets stay in the background: small, pale marks so the stars and figures read first
        marker(pg, t["optics"], x, y, ms * 0.68, 0.65, tint(INK[t["optics"]], 0.45))
        rr = 3.0 * ms
        placer.add((x - rr, y - rr, 2 * rr, 2 * rr))
        text = t.get("eye_label", t["short"]) if t["optics"] == "naked-eye" else t["short"]
        labels.append((x, y, text, t["optics"], rr + 1.0))

    # horizon & compass
    pg.circle(cx, cy, R, stroke="#374151", width=0.9)
    for i, d in enumerate(DIRS):
        az = i * 45
        big = len(d) == 1
        off = 7.5 * fs + (2 if big else 0)
        x = cx - (R + off) * math.sin(az * D2R)
        y = cy - (R + off) * math.cos(az * D2R)
        pg.text(x, y + (3 if big else 2.3) * fs, d, font="bold" if big else "regular",
                size=(8.5 if big else 6.2) * fs, color=TEXT if big else SOFT, align="center")

    for x, y in lab30:
        pg.text(x, y + fs30 * 0.35, lab_txt, font="bold", size=fs30, color="#5b6475", align="center",
                spacing=0.4, halo="#e4e7ee")

    # labels: targets first, then planets, then constellations, then bright stars
    fs_t, fs_c, fs_s = 5.5 * fs, 6.0 * fs, 5.4 * fs
    star_name_mag = 2.6 if R > 180 else 1.9
    labelled = set()
    for x, y, text, optics, gap in labels:
        if text in labelled:        # e.g. both halves of the Double Cluster: one label is enough
            continue
        w = pg.text_width(text, "bold", fs_t)
        spot = placer.place(x, y, w, fs_t, gap=gap)
        if spot:
            pg.text(spot[0], spot[1], text, font="bold", size=fs_t, color=tint(INK[optics], 0.3), halo="#ffffff")
            labelled.add(text)
    for p in mp["planets"]:
        if p["alt"] <= 0 or p["name"] in labelled:
            continue
        x, y = proj(p["alt"], p["az"])
        w = pg.text_width(p["name"], "bold", fs_t)
        spot = placer.place(x, y, w, fs_t, gap=3.2 * ds)
        if spot:
            pg.text(spot[0], spot[1], p["name"], font="bold", size=fs_t, color=PLANET_INK[p["name"]], halo="#ffffff")
    for alt, az, name, rank in sorted(mp["cons"], key=lambda c: (c[3], -c[0])):
        if rank > 2 and alt < 20 and R < 180:
            continue
        x, y = proj(alt, az)
        text = name.upper()
        w = pg.text_width(text, "bold", fs_c, spacing=0.6)
        spot = placer.place(x, y, w, fs_c, centered=True)
        if spot:
            pg.text(spot[0], spot[1], text, font="bold", size=fs_c, color="#374151", spacing=0.6, halo="#f5f7fb")
    for (x, y), m, name, _h in sorted(dots, key=lambda d: d[1]):
        if not name or m > star_name_mag or name in labelled:
            continue
        w = pg.text_width(name, "regular", fs_s)
        spot = placer.place(x, y, w, fs_s, gap=star_r(m, ds) + 1.2)
        if spot:
            pg.text(spot[0], spot[1], name, size=fs_s, color="#1f2937", halo="#f5f7fb")




# ------------------------------------------------------------------ pages
# Per month: a planning page (sun, Moon, what to look for), then one big map per chosen hour.

def fmt_lat(lat, lon):
    return f"{abs(lat):.2f}°{'N' if lat >= 0 else 'S'} {abs(lon):.2f}°{'E' if lon >= 0 else 'W'}"


def tz_label(tz):
    sign = "+" if tz >= 0 else "−"
    h = abs(tz)
    return f"UTC{sign}{int(h)}" + (f":{int(round((h % 1) * 60)):02d}" if h % 1 else "")


def times_text(o):
    hs = [hour_label(h) for h in o["hours"]]
    return f"{hs[0]}, {hs[1]} and {hs[2]}"


def header(pg, o, title, subtitle, W, M):
    pg.text(M, 40, title, font="bold", size=22, color=TEXT)
    pg.text(W - M, 30, o["place"] or "Custom site", font="bold", size=10, color=TEXT, align="right")
    pg.text(W - M, 43, f"{fmt_lat(o['lat'], o['lon'])} · {tz_label(o['tz'])} · Bortle {o['bortle']} sky",
            size=7.5, color=SOFT, align="right")
    if subtitle:
        pg.text(M, 56, subtitle, size=8.5, color=SOFT)
    pg.lines([(M, 64, W - M, 64)], RULE, 0.6)


def footer(pg, W, H, M, text, page_no):
    pg.text(M, H - 14, text, size=6.8, color=FAINT)
    pg.text(W - M, H - 14, f"Skylog · {page_no}", size=6.8, color=FAINT, align="right")


def section(pg, x, y, text):
    pg.text(x, y, text.upper(), font="bold", size=6.8, color=SOFT, spacing=0.5)


def paragraph(pg, x, y, text, width, size=8, color=SOFT, lead=1.32):
    for line in pg.wrap(text, width, size=size):
        pg.text(x, y, line, size=size, color=color)
        y += size * lead
    return y


def moon_strip(pg, x, y, w, plan):
    days = plan["moon_days"]
    cw = w / len(days)
    for dd in days:
        cx = x + (dd["day"] - 1) * cw
        s = dd["score"]
        shade = int(255 - 150 * min(1.0, s))
        pg.rect(cx + 0.6, y, cw - 1.2, 15, fill=f"#{shade:02x}{shade:02x}{min(255, shade + 8):02x}",
                stroke=RULE, width=0.3, radius=2)
        pg.text(cx + cw / 2, y + 10.2, str(dd["day"]), size=6.4, align="center",
                color=TEXT if s < 0.55 else "#ffffff", font="bold" if s < 0.08 else "regular")
        if dd["day"] in plan["new_moons"]:
            pg.circle(cx + cw / 2, y + 21, 2.6, fill=TEXT)
        if dd["day"] in plan["full_moons"]:
            pg.circle(cx + cw / 2, y + 21, 2.6, stroke=TEXT, width=0.7)


def legend(pg, x, y, o):
    section(pg, x, y, "Key")
    yy = y + 13
    names = {"naked-eye": "See with your eyes", "binoculars": f"Binoculars ({o['aperture']['binoculars']:g} mm)",
             "telescope": f"Telescope ({o['aperture']['telescope']:g} mm)"}
    for opt in OPTICS:
        if not o["mark"][opt]:
            continue
        marker(pg, opt, x + 4, yy - 2.6, 0.75, 0.65, tint(INK[opt], 0.45))   # as drawn on the map
        pg.text(x + 13, yy, names[opt], size=7.4, color=INK[opt], font="bold")
        yy += 11.5
    for i, m in enumerate((-1, 1, 3, 5)):
        pg.circle(x + 4 + i * 20, yy - 2.6, star_r(m, 1.3 * 1.15), fill="#05070d")
        pg.text(x + 9 + i * 20, yy, str(m), size=6.4, color=SOFT)
    pg.text(x + 86, yy, "star brightness (smaller = brighter)", size=6.4, color=SOFT)
    yy += 11
    pg.polyline([(x, yy - 2.6), (x + 14, yy - 2.6)], "#e3a857", 0.7, dash=(3, 2))
    pg.text(x + 19, yy, "the path the planets and the Moon follow", size=6.4, color=SOFT)
    yy += 10
    pg.rect(x, yy - 6, 14, 6.5, fill="#e4e7ee")
    pg.ops.append("1 J")
    pg.polyline([(x, yy - 6), (x + 14, yy - 6)], "#7b8496", 0.9, dash=(0.01, 2.8))
    pg.ops.append("0 J")
    pg.text(x + 19, yy, f"grey band: below {GLOW_ALT:.0f}° elevation, horizon glow hides faint objects", size=6.4, color=SOFT)
    return yy


def plan_page(doc, plan, o, W, H, page_no, g):
    """The month at a glance: sun and Moon, then what to look for with each kind of optics."""
    M = 22
    pg = doc.page(W, H)
    mname = calendar.month_name[plan["month"]]
    d = plan["date"]
    header(pg, o, f"{mname} {o['year']}",
           f"What to look for around {d.day} {mname}, between {plan_hours_span(o)}. Big maps for each time follow on the next pages.",
           W, M)
    sun = plan["sun"]
    if "dark" in sun and "dawn" in sun:
        dark = f"fully dark from {sun['dark']} to {sun['dawn']}"
    else:
        dark = "it never gets fully dark"
    y = 82
    section(pg, M, y, f"Sun on the {d.day}th")
    pg.text(M, y + 12, f"Sets {sun.get('sunset', '—')} · {dark} · rises {sun.get('sunrise', '—')}", size=8.5, color=TEXT)
    mx = M + 260
    section(pg, mx, y, f"Moonlight at {times_text(o)}")
    moon_strip(pg, mx, y + 4, W - M - mx, plan)
    mon = calendar.month_abbr[plan["month"]]
    nm = ", ".join(f"{x} {mon}" for x in plan["new_moons"]) or "none this month"
    fm = ", ".join(f"{x} {mon}" for x in plan["full_moons"]) or "none this month"
    pg.text(mx, y + 36, f"White days have no Moon in the sky at your times: the best nights for faint objects.   "
                        f"● New moon {nm}   ○ Full moon {fm}", size=6.8, color=SOFT)

    gap = 18
    cw = (W - 2 * M - 2 * gap) / 3
    top = 140
    row_h = 12.4
    bottom = H - 34
    intro = {"naked-eye": "No equipment needed.",
             "binoculars": "Too faint for your eyes, easy in binoculars.",
             "telescope": "Needs a telescope from your sky."}
    for ci, opt in enumerate(OPTICS):
        x = M + ci * (cw + gap)
        rows = [t for t in plan["targets"] if t["optics"] == opt]
        marker(pg, opt, x + 4, top - 3.2)
        title = {"naked-eye": "WITH YOUR EYES", "binoculars": "BINOCULARS", "telescope": "TELESCOPE"}[opt]
        title += "" if opt == "naked-eye" else f"  {o['aperture'][opt]:g} mm"
        pg.text(x + 12, top, title, font="bold", size=9.5, color=INK[opt], spacing=0.3)
        pg.text(x + 12, top + 10.5, f"{intro[opt]} {len(rows)} object{'s' if len(rows) != 1 else ''} this month.",
                size=6.8, color=SOFT)
        yh = top + 25
        bar_w = 9 * (4.4 + 0.95)
        cols = {"bar": x + cw - bar_w, "best": x + cw - bar_w - 47, "mag": x + cw - bar_w - 52,
                "type": x + cw - bar_w - 52 - 16 - 44, "name": x}
        for xx, label, al in ((cols["name"], "OBJECT", "left"), (cols["type"], "TYPE", "left"),
                              (cols["mag"], "MAG", "right"), (cols["best"], "BEST TIME", "left"),
                              (x + cw, "LIGHT POLLUTION", "right")):
            pg.text(xx, yh, label, size=5.4, color=FAINT, font="bold", spacing=0.2, align=al)
        pg.lines([(x, yh + 3, x + cw, yh + 3)], RULE, 0.5)
        y = yh + 4
        reserve, extra_lines = 0, []
        if opt == "naked-eye" and plan["constellations"]:
            extra_lines = pg.wrap(", ".join(c["name"] for c in plan["constellations"]), cw, size=6.8)
            reserve = 20 + 8.6 * len(extra_lines)
        if opt == "telescope" and plan["stretch"]:
            reserve = 48
        fit = max(0, int((bottom - reserve - y - 18) // row_h))
        shown, more = rows[:fit], rows[fit:]
        for i, t in enumerate(shown):
            t["_listed"] = True
            ry = y + (i + 1) * row_h
            if i % 2 == 0:
                pg.rect(x - 2, ry - 8.6, cw + 4, row_h, fill="#f6f7f9")
            nm_ = pg.fit(t["name"], cols["type"] - cols["name"] - (11 if t["seen"] else 5), "bold", 7.2)
            wnm = pg.text(cols["name"], ry, nm_, font="bold", size=7.2, color=TEXT)
            if t["seen"]:
                tick(pg, cols["name"] + wnm + 2.2, ry - 0.6, 5)
            pg.text(cols["type"], ry, pg.fit(t["type"], cols["mag"] - cols["type"] - 15, size=6.3), size=6.3, color=SOFT)
            pg.text(cols["mag"], ry, f"{t['mag']:.1f}", size=6.6, color=TEXT, align="right")
            hh = plan["hours"][t["best_hour"]]
            pg.text(cols["best"], ry, f"{hour_label(hh['hour'])} {t['best_alt']:.0f}° {direction(t['best_az'])}",
                    size=6.2, color=SOFT)
            draw_bortle_bar(pg, cols["bar"], ry - 6.2, t["max_bortle"], o["bortle"], cell=4.4, gap=0.95)
        y += (len(shown) + 1) * row_h
        if not rows:
            pg.text(x, y + 2, "Nothing extra for this at your times this month.", size=6.8, color=FAINT)
            y += 12
        if more:
            for line in pg.wrap("Also worth a look: " + ", ".join(t["short"] for t in more), cw, size=6.5)[:3]:
                pg.text(x, y, line, size=6.5, color=SOFT)
                y += 8.3
        if extra_lines:
            y = max(y + 4, bottom - reserve + 6)
            section(pg, x, y, "Constellations to find")
            y += 10
            for line in extra_lines:
                pg.text(x, y, line, size=6.8, color=TEXT)
                y += 8.6
        if opt == "telescope" and plan["stretch"]:
            y = max(y + 4, bottom - reserve + 6)
            section(pg, x, y, f"Too faint for a Bortle {o['bortle']} sky")
            y += 10
            txt = "Try these from a darker place: " + ", ".join(
                f"{t['short']} (Bortle {t['max_bortle']}, {OPTICS_NAME[t['optics']].lower()})" for t in plan["stretch"][:12])
            for line in pg.wrap(txt, cw, size=6.5)[:3]:
                pg.text(x, y, line, size=6.5, color=SOFT)
                y += 8.3
    footer(pg, W, H, M, "Light pollution bar: 1 = very dark countryside, 9 = city centre. The more squares are coloured, the "
                        "easier the object. If the colour reaches the little arrow (your sky), you should be able to see it.",
           page_no)
    return pg


def plan_hours_span(o):
    return f"{hour_label(o['hours'][0])} and {hour_label(o['hours'][-1])}"


def map_page(doc, plan, k, o, W, H, page_no):
    """One big all-sky map for one hour, with a side list of what's up and where to look."""
    M = 22
    pg = doc.page(W, H)
    mname = calendar.month_name[plan["month"]]
    hh = plan["hours"][k]
    when = hh["date"]
    s = hh["sun_alt"]
    if s > -0.833:
        sky = "the Sun is still up"
    elif s > -12:
        sky = "the sky is still quite bright (twilight)"
    elif s > -18:
        sky = "the sky is almost dark (late twilight)"
    else:
        sky = "the sky is fully dark"
    header(pg, o, f"{mname} {o['year']} · {hour_label(hh['hour'])}",
           f"{when.day} {calendar.month_name[when.month]} at {hour_label(hh['hour'])}: {sky}. "
           "Hold the page above your head with the direction you're facing at the bottom.", W, M)
    top, bottom = 72, H - 26
    R = (bottom - top) / 2 - 16
    cx, cy = M + 18 + R, top + (bottom - top) / 2
    targets = [t for t in plan["targets"] if t.get("_listed")]
    draw_map(pg, cx, cy, R, plan["maps"][k], targets, k, o)

    # side panel: what's marked on this map, with height and direction
    px = cx + R + 40
    pw = W - M - px
    y = top + 14
    section(pg, px, y, f"Up at {hour_label(hh['hour'])}: how high and which way")
    y += 6
    up = [t for t in targets if o["mark"][t["optics"]] and t["pos"][k][0] > 0]
    groups = [(opt, [t for t in up if t["optics"] == opt]) for opt in OPTICS]
    legend_h = 78
    avail = bottom - legend_h - 20 - y
    n_rows = sum(len(r) + 1 for _, r in groups if r)
    row_h = 10.2
    cols = 1 if n_rows * row_h <= avail else 2
    colw = pw if cols == 1 else (pw - 12) / 2
    per_col = int(avail // row_h)
    col, line = 0, 0

    def pos():
        return px + col * (colw + 12), y + (line + 1) * row_h

    for opt, rows in groups:
        if not rows:
            continue
        if line + 2 > per_col:
            col, line = col + 1, 0
            if col >= cols:
                break
        x0, yy = pos()
        pg.text(x0, yy + 1, {"naked-eye": "With your eyes", "binoculars": "Binoculars", "telescope": "Telescope"}[opt],
                font="bold", size=7.2, color=INK[opt])
        line += 1
        for t in sorted(rows, key=lambda t: -t["pos"][k][0]):
            if line >= per_col:
                col, line = col + 1, 0
                if col >= cols:
                    break
            x0, yy = pos()
            alt, az = t["pos"][k]
            low = alt < GLOW_ALT
            marker(pg, opt, x0 + 3.5, yy - 2.5, 0.75, 0.7)
            where = f"{alt:.0f}° {direction(az)}" + (" (low)" if low else "")
            ww = pg.text_width(where, size=6.6)
            name = t["name"] if t["type"] in ("Planet", "Star") else t["name"].replace(" / ", " · ")
            pg.text(x0 + 10, yy, pg.fit(name, colw - 16 - ww, "bold" if not low else "regular", 6.9),
                    font="bold" if not low else "regular", size=6.9, color=TEXT if not low else FAINT)
            pg.text(x0 + colw, yy, where, size=6.6, color=SOFT if not low else FAINT, align="right")
            line += 1
    if not up:
        pg.text(px, y + 12, "Nothing from the lists is up at this time.", size=7.5, color=FAINT)
    legend(pg, px, bottom - legend_h + 6, o)
    footer(pg, W, H, M, "The middle of the circle is straight above you; the edge is the horizon. "
                        "Degrees are height above the horizon (90° = overhead).", page_no)
    return pg


def cover_page(doc, plans, o, W, H, g):
    M = 26
    pg = doc.page(W, H)
    place = o["place"] or "Custom site"
    pg.text(M, 62, f"Sky atlas {o['year']}", font="bold", size=32, color=TEXT)
    pg.text(M, 83, f"{place} · {fmt_lat(o['lat'], o['lon'])} · {tz_label(o['tz'])}", size=11.5, color=SOFT)
    pg.text(M, 99, f"Maps for {times_text(o)} · Bortle {o['bortle']} sky ({BORTLE_LABEL[o['bortle']].lower()}) · "
                   f"binoculars {o['aperture']['binoculars']:g} mm · telescope {o['aperture']['telescope']:g} mm",
            size=8.5, color=SOFT)

    # left: the year at a glance
    tw = W * 0.52
    y = 132
    section(pg, M, y, "The year at a glance")
    cols = [M, M + 62, M + 222, M + 278, M + 336, M + 368, M + 404]
    y += 15
    for cx, h in zip(cols, ["Month", "Planets", "New moon", "Full moon", "Eyes", "Binoc.", "Scope"]):
        pg.text(cx, y, h.upper(), font="bold", size=5.8, color=FAINT, spacing=0.3)
    pg.lines([(M, y + 4, M + tw - 8, y + 4)], RULE, 0.6)
    for i, p in enumerate(plans):
        y += 15.5
        if i % 2 == 0:
            pg.rect(M - 3, y - 10.5, tw - 2, 15.5, fill="#f6f7f9")
        mon = calendar.month_abbr[p["month"]]
        pls = [t["name"] for t in p["targets"] if t["type"] == "Planet"]
        pg.text(cols[0], y, calendar.month_name[p["month"]], font="bold", size=8, color=TEXT)
        pg.text(cols[1], y, pg.fit(", ".join(pls) or "—", cols[2] - cols[1] - 6, size=7.4), size=7.4, color=TEXT)
        pg.text(cols[2], y, ", ".join(f"{d} {mon}" for d in p["new_moons"][:1]) or "—", size=7.4, color=TEXT)
        pg.text(cols[3], y, ", ".join(f"{d} {mon}" for d in p["full_moons"][:1]) or "—", size=7.4, color=TEXT)
        for j, k in enumerate(OPTICS):
            pg.text(cols[4 + j], y, str(sum(1 for t in p["targets"] if t["optics"] == k)), font="bold", size=8,
                    color=INK[k])
    y += 16
    pg.text(M, y, "Numbers are how many objects each month has for your eyes, binoculars and telescope.", size=6.8, color=SOFT)

    # right: how to use it, in plain words
    x = M + tw + 18
    w = W - M - x
    y = 132
    section(pg, x, y, "How to use this atlas")
    y += 15
    b = o["bortle"]
    paras = [
        ("Reading a map", "Each circle is the whole sky. The edge is the horizon and the middle is straight above you. "
                          "Hold the page over your head and turn it so the direction you're facing is at the bottom. "
                          "East and west look swapped compared with a normal map. That's expected, because you're looking "
                          "up at the sky, not down at the ground."),
        ("Which night", "Each month shows the sky on the 15th. Earlier in the month the same view comes about an hour "
                        "later; later in the month, about an hour earlier."),
        ("The Moon", "The Moon isn't drawn because it moves a lot during a month. Each month has a moon calendar "
                     "instead: pick the white days for faint objects."),
        ("What to look at", "Each object is listed once, under the simplest way to see it: your eyes (circle), binoculars "
                            "(square) or a telescope (diamond). Anything you can see with your eyes looks even better "
                            "in binoculars. A green tick means it's already in your Skylog."),
        ("Light pollution", f"Everything assumes a Bortle {b} sky with no Moon. The coloured bar next to each object "
                            "shows how much light pollution it can handle. The more squares are coloured, the easier "
                            "it is. If the colour reaches the little arrow (your sky), you should be able to see it."),
        ("Brightness (MAG)", f"Brightness is given as a magnitude: smaller numbers are brighter. From your sky you'll "
                               f"easily notice stars down to about {BORTLE_NELM[b] - PRACTICAL_MARGIN:.1f} (the very faintest, "
                               f"with effort, are about {BORTLE_NELM[b]:.1f}); the binoculars go about {g['binoculars']:.1f} "
                               f"further and the telescope about {g['telescope']:.1f} further. Fuzzy objects like galaxies are "
                               "harder than their number suggests, and that's already taken into account."),
    ]
    for h, body in paras:
        pg.text(x, y, h, font="bold", size=8.2, color=TEXT)
        y = paragraph(pg, x, y + 11, body, w, size=7.6) + 6

    # the Bortle scale along the bottom
    y = max(y, 400) + 8
    y = H - 100 if y < H - 100 else y
    section(pg, M, y, "The Bortle scale of light pollution")
    y += 8
    bw = (W - 2 * M) / 9
    for i in range(1, 10):
        bx = M + (i - 1) * bw
        pg.rect(bx + 1, y, bw - 2, 14, fill=BORTLE_INK[i], radius=2)
        pg.text(bx + bw / 2, y + 10, str(i), font="bold", size=8, color="#ffffff", align="center")
        for j, line in enumerate(pg.wrap(BORTLE_LABEL[i], bw - 6, size=6.8)):
            pg.text(bx + bw / 2, y + 25 + j * 8.5, line, size=6.8, color=SOFT, align="center")
        if i == b:
            pg.polyline([(bx + bw / 2 - 4, y - 7), (bx + bw / 2 + 4, y - 7), (bx + bw / 2, y - 2)], None, fill=TEXT)
    footer(pg, W, H, M, "Made offline by Skylog. Each month: a planning page, then one big map for each of your times.", 1)
    doc.bookmark(f"Sky atlas {o['year']}")


# ------------------------------------------------------------------ entry point

def build_atlas(opts, seen=frozenset()):
    o = normalize(opts)
    W, H = PAPER[o["paper"]]
    g = gains(o)
    doc = Document(f"Sky atlas {o['year']} · {o['place'] or fmt_lat(o['lat'], o['lon'])}",
                   {"regular": FONTS / "Lato-Regular.ttf", "bold": FONTS / "Lato-Bold.ttf"})
    plans = [month_plan(o, m, seen) for m in o["months"]]
    cover_page(doc, plans, o, W, H, g)
    for plan in plans:
        doc.bookmark(calendar.month_name[plan["month"]], len(doc.pages))
        plan_page(doc, plan, o, W, H, len(doc.pages) + 1, g)     # decides which targets are listed (and marked)
        for k in range(len(plan["hours"])):
            map_page(doc, plan, k, o, W, H, len(doc.pages) + 1)
    return doc.output(), o


def filename(o):
    import re
    place = re.sub(r"[^A-Za-z0-9]+", "-", o["place"]).strip("-") or "sky"
    months = "" if len(o["months"]) == 12 else "-" + "-".join(calendar.month_abbr[m] for m in o["months"][:3])
    return f"Skylog-sky-maps-{o['year']}{months}-{place}.pdf"
