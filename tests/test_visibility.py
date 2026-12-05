"""The deep-sky visibility model should match long-standing observing experience."""
import unittest

from skylogger.astro import catalog
from skylogger import visibility as V

CAT = {d["id"]: d for d in catalog()["dsos"]}
DARK = (-30, -90, 0)      # sun far below the horizon, no Moon


def max_b(oid, optics="naked-eye", aperture=None, alt=60):
    return V.dso_max_bortle(CAT[oid], alt, *DARK, optics, aperture) or 0


class DeepSkyVisibilityTests(unittest.TestCase):
    def test_andromeda_by_eye_needs_a_suburban_or_darker_sky(self):
        self.assertTrue(4 <= max_b("M31") <= 6)

    def test_faint_galaxies_are_not_binocular_targets_from_town(self):
        # the old model listed these for binoculars even at Bortle 7
        for oid in ("M101", "M51", "M74", "M33", "M81"):
            self.assertLess(max_b(oid, "binoculars", 50), 7, oid)
        self.assertLessEqual(max_b("M101", "binoculars", 50), 3)

    def test_high_surface_brightness_objects_survive_city_skies_in_a_telescope(self):
        self.assertGreaterEqual(max_b("M57", "telescope", 200), 8)       # Ring Nebula
        self.assertGreaterEqual(max_b("M13", "telescope", 200), 8)       # Hercules globular

    def test_optics_help_galaxies_much_less_than_stars(self):
        # a 200 mm telescope reaches ~6.7 mag deeper for stars; for a faint galaxy the gain in sky tolerance is small
        self.assertLessEqual(max_b("M101", "telescope", 200), 6)
        self.assertGreater(max_b("M101", "telescope", 200), max_b("M101", "binoculars", 50))

    def test_a_galaxy_is_harder_than_a_star_of_the_same_magnitude(self):
        star_like = dict(CAT["M101"], size=0.3, size2=0.3, type="pn")   # same light squeezed into a dot
        self.assertGreater(V.dso_max_bortle(star_like, 60, *DARK, "binoculars", 50) or 0, max_b("M101", "binoculars", 50))

    def test_moonlight_and_twilight_hurt(self):
        moonlit = V.dso_max_bortle(CAT["M31"], 60, -30, 40, 0.9) or 0
        self.assertLess(moonlit, max_b("M31"))
        self.assertLess(V.sky_brightness(5, 4.8), V.sky_brightness(5))

    def test_practical_limit_matches_an_observer_at_bortle_7(self):
        # an observer at a Bortle 7 site notices ~4.0 overhead: 41 Ari (3.6) and γ Ari (3.9) only when high;
        # a 76 mm telescope shows ~8.0-8.8
        from datetime import datetime, timezone
        from skylogger.astro import airmass, compute_sky, low_sky_coeff, practical_limit
        sky = compute_sky(10.0, 0.0, datetime(2026, 12, 1, 22, 0, tzinfo=timezone.utc), 7)   # Aries high
        self.assertAlmostEqual(sky["limit_mag"], 4.0, places=1)
        ari = {s["name"]: s["vis"] for s in sky["stars"] if s["con"] == "Ari" and s["name"]}
        self.assertTrue(ari["Hamal"] and ari["Bharani"] and ari["Mesarthim"])     # all high up here
        seen_at = lambda mag, alt: mag + low_sky_coeff(7) * (airmass(alt) - 1) <= sky["limit_mag"]
        self.assertFalse(seen_at(3.88, 40))          # γ Ari lower down: not noticed
        self.assertFalse(seen_at(3.61, 25))          # 41 Ari low: not noticed
        from skylogger.stats import optics_gain
        self.assertAlmostEqual(practical_limit(7, -30, -90, 0) + optics_gain({"optics": "telescope", "aperture_mm": 76}),
                               8.4, delta=0.3)

    def test_orion_nebula_is_a_fuzzy_star_only_when_high_from_town(self):
        # observer at Bortle 7: two points low in the evening, a fuzzy star once it's well up
        self.assertFalse(V.dso_visible(CAT["M42"], 30, 7))
        self.assertTrue(V.dso_visible(CAT["M42"], 55, 7))

    def test_sightings_are_read_more_generously_than_plans(self):
        planned = V.dso_max_bortle(CAT["M42"], 30, -30, 40, 0.7) or 0
        seen = V.dso_max_bortle(CAT["M42"], 30, -30, 40, 0.7, practical=False) or 0
        self.assertGreater(seen, planned)

    def test_visible_follows_the_optics_in_use(self):
        from datetime import datetime, timezone
        from skylogger.astro import compute_sky
        when = datetime(2027, 1, 15, 21, 0, tzinfo=timezone.utc)
        eye = compute_sky(10.0, 0.0, when, 7, 50, 76, "naked-eye")
        bino = compute_sky(10.0, 0.0, when, 7, 50, 76, "binoculars")
        scope = compute_sky(10.0, 0.0, when, 7, 50, 76, "telescope")
        self.assertLess(eye["counts"]["stars_visible"], bino["counts"]["stars_visible"])
        self.assertLessEqual(bino["counts"]["dsos_visible"], scope["counts"]["dsos_visible"])
        self.assertAlmostEqual(bino["optics_limit"] - bino["limit_mag"], 3.67, places=1)
        # constellations are recognised by eye, whatever you're holding
        self.assertEqual(eye["counts"]["constellations_visible"], scope["counts"]["constellations_visible"])

    def test_own_limit_overrides_bortle(self):
        from datetime import datetime, timezone
        from skylogger.astro import compute_sky
        when = datetime(2027, 1, 15, 3, 0, tzinfo=timezone.utc)   # dark, no Moon at this site
        own = compute_sky(10.0, 0.0, when, 7, eye_limit=4.6)
        self.assertTrue(own["eye_limit_set"])
        self.assertAlmostEqual(own["limit_mag"], 4.6, places=1)
        self.assertGreater(own["counts"]["stars_visible"], compute_sky(10.0, 0.0, when, 7)["counts"]["stars_visible"])

    def test_every_catalog_object_gets_an_answer(self):
        for d in CAT.values():
            self.assertIn(V.dso_how(d, 45, 5), ("naked-eye", "binoculars", "telescope", "beyond"))


if __name__ == "__main__":
    unittest.main()
