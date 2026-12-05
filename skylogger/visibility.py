"""Can an extended object (galaxy, nebula, cluster) be seen? A contrast model.

Stars are points: whether you see one depends on its total brightness, and optics
help a lot (a 200 mm telescope gathers ~800x the light of your pupil).

Galaxies and nebulae are different. Their light is spread out, so what matters is
their *surface brightness* compared with the sky glow behind them, and whether
that contrast is enough for the eye at that apparent size. Light pollution brightens
the background, so it hurts diffuse objects far more than stars. Optics cannot make
a surface brighter: they magnify the object (which helps the eye) but dim the
background along with it (which hurts). This follows the approach of R. N. Clark,
"Visual Astronomy of the Deep Sky" (1990), using Blackwell's (1946) measurements of
the eye's contrast threshold.

All magnitudes per square arcsecond are written "mag/as2".
"""
import math

from .astro import BORTLE_NELM, PRACTICAL_MARGIN, airmass, catalog, limiting_magnitude, low_sky_coeff

TRANSMISSION = 0.8        # light that gets through binocular / telescope glass and mirrors
EYE_PUPIL = 7.0           # mm, dark adapted
DETECT_MARGIN = 0.50      # log10 contrast above the lab 50% threshold: what you will notice when planning
SIGHTING_MARGIN = 0.20    # smaller margin when reading a logged sighting (you looked for it, so near-threshold counts)

# Blackwell (1946) threshold contrast, as log10(C), for a disc of a given angular size (arcmin)
# seen against a background of a given brightness (mag/as2 at the eye).
_SIZES = [1.0, 3.6, 9.7, 18.2, 55.2, 121.0, 360.0]
_BACKGROUNDS = [16.3, 18.8, 21.3, 23.8, 26.3]
_LOG_C = [
    # 1'    3.6'   9.7'   18.2'  55.2'  121'   360'
    [0.91, -0.20, -0.80, -1.15, -1.60, -1.75, -1.90],    # 16.3  (bright: e.g. city sky to the naked eye)
    [1.45, 0.34, -0.40, -0.80, -1.30, -1.50, -1.70],     # 18.8
    [2.11, 1.00, 0.18, -0.30, -0.92, -1.20, -1.40],      # 21.3  (dark sky to the naked eye)
    [2.90, 1.80, 0.90, 0.30, -0.40, -0.70, -0.90],       # 23.8  (dark sky through a telescope)
    [3.70, 2.60, 1.60, 0.90, 0.10, -0.20, -0.40],        # 26.3
]

# How the light of each kind of object is spread: (fraction of the diameter, fraction of the light).
# The eye picks up the brightest part first - for a galaxy that is usually only its core.
_PROFILES = {
    "galaxy": [(1.0, 1.0), (0.5, 0.5), (0.25, 0.2), (0.1, 0.1)],  # spiral / irregular: disc plus a small bright bulge
    "elliptical": [(1.0, 1.0), (0.5, 0.7), (0.25, 0.45)],       # ellipticals are much more concentrated
    "globular": [(1.0, 1.0), (0.5, 0.7), (0.25, 0.4)],
    "nebula": [(1.0, 1.0), (0.5, 0.45), (0.2, 0.2)],             # bright nebulae have bright knots (M42, M8)
    "planetary": [(1.0, 1.0)],
    "cluster": [(1.0, 1.0)],                                       # scattered stars: no bright core to pick up
}
# Typical sky brightness (mag/as2, SQM reading) at the zenith for each Bortle class: middle of the usual ranges
BORTLE_SQM = {1: 21.95, 2: 21.8, 3: 21.5, 4: 20.9, 5: 20.0, 6: 19.2, 7: 18.65, 8: 18.1, 9: 17.5}
_GROUP = {"s": "galaxy", "e": "elliptical", "i": "galaxy", "sd": "galaxy", "gc": "globular",
          "sfr": "nebula", "en": "nebula", "rn": "nebula", "snr": "nebula", "pn": "planetary",
          "oc": "cluster", "pos": "cluster"}

DEFAULT_APERTURE = {"binoculars": 50.0, "telescope": 150.0}


def _interp1(x, xs, ys):
    if x <= xs[0]:
        return ys[0] + (ys[1] - ys[0]) * (x - xs[0]) / (xs[1] - xs[0])
    for i in range(len(xs) - 1):
        if x <= xs[i + 1]:
            return ys[i] + (ys[i + 1] - ys[i]) * (x - xs[i]) / (xs[i + 1] - xs[i])
    return ys[-1] + (ys[-1] - ys[-2]) * (x - xs[-1]) / (xs[-1] - xs[-2])


def threshold_log_c(background, size_arcmin):
    """log10 of the contrast the eye needs (Blackwell 50% threshold)."""
    lx = math.log10(max(0.3, min(size_arcmin, 360.0)))
    lsizes = [math.log10(s) for s in _SIZES]
    rows = [_interp1(lx, lsizes, row) for row in _LOG_C]
    return _interp1(background, _BACKGROUNDS, rows)


def sky_brightness(bortle, nelm=None):
    """Sky surface brightness (mag/as2) for a Bortle class, brightened by twilight or moonlight.

    `nelm` is the naked-eye limit right now; if twilight or the Moon pushed it below the
    class's usual value, the sky is brighter by ~1.5 mag/as2 per magnitude lost
    (the slope of the standard NELM-SQM relation in this range).
    """
    sky = BORTLE_SQM[bortle]
    if nelm is not None:
        sky -= 1.5 * max(0.0, BORTLE_NELM[bortle] - nelm)
    return sky


def _magnifications(optics, aperture):
    """Magnifications an observer would try with this kit (exit pupil = aperture / magnification)."""
    if optics == "naked-eye":
        return [1.0]
    if optics == "binoculars":
        return [max(6.0, aperture / 5.0)]                 # 50 mm -> 10x, exit pupil 5 mm
    return [aperture / p for p in (6.0, 4.0, 3.0, 2.0, 1.5, 1.0) if aperture / p >= 15]


def _margins(practical):
    """(star margin in mag, contrast margin in log10).

    practical=True  - planning: what you'll notice when you look (Bortle limits are 'with effort' limits)
    practical=False - reading a logged sighting: it only proves the object was above the detection limit
    """
    return (PRACTICAL_MARGIN, DETECT_MARGIN) if practical else (0.0, SIGHTING_MARGIN)


def _visible(mag, size_a, size_b, group, alt, bortle, nelm, optics, aperture, practical=True):
    if alt <= 0:
        return False
    star_margin, contrast_margin = _margins(practical)
    k_ext = low_sky_coeff(bortle)                         # extinction + horizon glow
    m = mag + k_ext * (airmass(alt) - 1)                 # dimmed by the air we look through
    # never easier than a star of the same total brightness
    gain = 0.0 if optics == "naked-eye" else max(0.0, 5 * math.log10(aperture / EYE_PUPIL) - 0.6)
    if m > nelm - star_margin + gain:
        return False
    sky = sky_brightness(bortle, nelm)
    a, b = max(size_a, 0.2), max(size_b or size_a, 0.2)
    diam = math.sqrt(a * b)                                # arcmin, equivalent circle
    for frac_d, frac_l in _PROFILES.get(group, _PROFILES["nebula"]):
        d = diam * frac_d
        area = math.pi / 4 * (d * 60) ** 2                 # arcsec^2
        sb = m - 2.5 * math.log10(frac_l) + 2.5 * math.log10(area)
        # the object adds its light on top of the sky; contrast is the ratio of the two
        log_c = math.log10(10 ** (-0.4 * (sb - sky)))
        for mag_x in _magnifications(optics, aperture):
            exit_pupil = min(EYE_PUPIL, (aperture if optics != "naked-eye" else EYE_PUPIL) / mag_x)
            t = TRANSMISSION if optics != "naked-eye" else 1.0
            background = sky - 5 * math.log10(exit_pupil / EYE_PUPIL) - 2.5 * math.log10(t)
            if log_c >= threshold_log_c(background, d * mag_x) + contrast_margin:
                return True
    return False


def dso_group(d):
    return _GROUP.get(d.get("type"), "nebula")


_members = {}
CATALOG_STAR_LIMIT = 6.5      # the star catalogue is complete to about this magnitude
THIRD_STAR_BELOW_TOTAL = 3.0  # an open cluster's 3rd-brightest star is typically ~3 mag fainter than its total light


def cluster_star_mags(d, radius_frac=1.0):
    """Magnitudes of catalogue stars (to mag 6.5) inside an object's outline (or part of it), brightest first."""
    key = (d["id"], radius_frac)
    if key not in _members:
        r = (d.get("size") or 1.0) / 2 / 60 * radius_frac    # radius in degrees
        cd, sd = math.cos(math.radians(d["dec"])), math.sin(math.radians(d["dec"]))
        mags = []
        for s in catalog()["stars"]:
            if abs(s["dec"] - d["dec"]) > r:
                continue
            c = sd * math.sin(math.radians(s["dec"])) + cd * math.cos(math.radians(s["dec"])) * \
                math.cos(math.radians(s["ra"] - d["ra"]))
            if math.degrees(math.acos(max(-1.0, min(1.0, c)))) <= r:
                mags.append(s["mag"])
        _members[key] = sorted(mags)
    return _members[key]


def _stars_visible(d, alt, bortle, nelm, optics, aperture, practical=True):
    """Objects you see by their stars rather than by a glow.

    * open clusters: seen once about three member stars are (e.g. the Hyades' V, M34 in a telescope);
      when the catalogue has fewer than three, the 3rd star is estimated from the cluster's total light
    * nebulae with a star in the middle (M42's Trapezium, M8's cluster): seen as a fuzzy star once that star is
    """
    if alt <= 0:
        return False
    group = dso_group(d)
    if group == "cluster":
        mags = cluster_star_mags(d)
        third = mags[2] if len(mags) >= 3 else max(d["mag"] + THIRD_STAR_BELOW_TOTAL,
                                                   mags[-1] if mags else 0.0, CATALOG_STAR_LIMIT)
    elif group == "nebula":
        # a "fuzzy star": the stars in the bright central part (M42's Trapezium) blended with the glow
        # around them (~20% of the nebula's light) read as one hazy point
        mags = cluster_star_mags(d, 0.25)
        if not mags:
            return False
        flux = sum(10 ** (-0.4 * m) for m in mags) + 0.2 * 10 ** (-0.4 * d["mag"])
        third = -2.5 * math.log10(flux)
    else:
        return False
    k_ext = low_sky_coeff(bortle)
    gain = 0.0 if optics == "naked-eye" else max(0.0, 5 * math.log10(aperture / EYE_PUPIL) - 0.6)
    return third + k_ext * (airmass(alt) - 1) <= nelm - _margins(practical)[0] + gain


def dso_visible(d, alt, bortle, nelm=None, optics="naked-eye", aperture=None, practical=True):
    """Is this deep-sky object visible with this optics under this Bortle class?

    `nelm` is the naked-eye *detection* limit at that moment (lower in twilight or moonlight);
    without it, a dark moonless night is assumed. `practical`: see _margins.
    """
    bortle = max(1, min(9, int(bortle)))
    ap = float(aperture or DEFAULT_APERTURE.get(optics, EYE_PUPIL))
    nelm = BORTLE_NELM[bortle] if nelm is None else nelm
    if _stars_visible(d, alt, bortle, nelm, optics, ap, practical):
        return True
    return _visible(d["mag"], d.get("size") or 1.0, d.get("size2") or d.get("size") or 1.0,
                    dso_group(d), alt, bortle, nelm, optics, ap, practical)


def dso_ok_by_bortle(d, alt, sun_alt, moon_alt, illum, optics="naked-eye", aperture=None, practical=True):
    """[visible under Bortle 1, ..., Bortle 9] with this optics at this moment."""
    return [dso_visible(d, alt, b, limiting_magnitude(b, sun_alt, moon_alt, illum), optics, aperture, practical)
            for b in range(1, 10)]


def dso_max_bortle(d, alt, sun_alt, moon_alt, illum, optics="naked-eye", aperture=None, practical=True):
    """Brightest sky (highest Bortle class) the object can still be seen in, or None if not even Bortle 1."""
    ok = dso_ok_by_bortle(d, alt, sun_alt, moon_alt, illum, optics, aperture, practical)
    best = None
    for i, v in enumerate(ok, 1):
        if v:
            best = i
    return best


def dso_how(d, alt, bortle, nelm=None, binocular_mm=50.0, telescope_mm=200.0):
    """Simplest optics that shows it tonight: naked-eye / binoculars / telescope / beyond."""
    if dso_visible(d, alt, bortle, nelm):
        return "naked-eye"
    if dso_visible(d, alt, bortle, nelm, "binoculars", binocular_mm):
        return "binoculars"
    if dso_visible(d, alt, bortle, nelm, "telescope", telescope_mm):
        return "telescope"
    return "beyond"


__all__ = ["dso_visible", "dso_max_bortle", "dso_ok_by_bortle", "dso_how", "sky_brightness", "BORTLE_NELM"]
