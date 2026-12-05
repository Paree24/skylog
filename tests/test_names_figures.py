"""Readable names and constellation figures."""
import json
import unittest
from pathlib import Path

from skylogger.astro import catalog
from skylogger.names import greek_words

RAW = Path(__file__).resolve().parent.parent / "data" / "raw"


class GreekWordsTests(unittest.TestCase):
    def test_letters_become_words_with_the_constellation_genitive(self):
        self.assertEqual(greek_words("γ Ari"), "Gamma Arietis")
        self.assertEqual(greek_words("δ And"), "Delta Andromedae")
        self.assertEqual(greek_words("θ1 Tau"), "Theta1 Tauri")
        self.assertEqual(greek_words("ο¹ Eri"), "Omicron1 Eridani")
        self.assertEqual(greek_words("ι Ori"), "Iota Orionis")

    def test_plain_names_are_untouched(self):
        for t in ("Sirius", "HIP 12345", "M42 Orion Nebula", "72 Tau", "", None):
            self.assertEqual(greek_words(t), t)

    def test_checklist_has_no_greek_letters(self):
        from skylogger.checklist import checklist
        for it in checklist():
            self.assertFalse(any("α" <= ch <= "ω" for ch in it["name"] + it.get("detail", "")), it["name"])


class ConstellationFiguresTests(unittest.TestCase):
    def test_every_figure_uses_the_listed_stars(self):
        stel = json.loads((RAW / "constellation-figures.json").read_text(encoding="utf-8"))["constellations"]
        cat = catalog()
        stars = {s["hip"]: s for s in cat["stars"]}
        cons = {c["id"]: c for c in cat["constellations"]}
        self.assertEqual(set(stel), set(cons))
        for abbr, segs in stel.items():
            self.assertEqual(sorted({h for seg in segs for h in seg}), cons[abbr]["members"], abbr)
            for seg, drawn in zip(segs, cons[abbr]["lines"]):
                self.assertEqual(len(seg), len(drawn), abbr)
                for hip, (ra, dec, _mag) in zip(seg, drawn):
                    self.assertAlmostEqual(stars[hip]["ra"], ra, places=3)
                    self.assertAlmostEqual(stars[hip]["dec"], dec, places=3)

    def test_license_notice_ships_with_the_data(self):
        self.assertIn("CC BY-SA 4.0", (RAW / "LICENSE-constellation-figures.txt").read_text(encoding="utf-8"))


class MislabelledSightingTests(unittest.TestCase):
    """A faint star logged 'by eye' (really a telescope sighting) shouldn't decide the night's sky on its own."""

    SESSION = {"date": "2026-11-30", "lat": 10.0, "lon": 0.0, "tz": 0.0, "bortle": 7, "items": [
        {"id": "a", "kind": "constellation", "ref": "Ori", "name": "Orion", "time": "23:30", "optics": "naked-eye"},
        {"id": "b", "kind": "constellation", "ref": "Tau", "name": "Taurus", "time": "23:35", "optics": "naked-eye"},
        {"id": "c", "kind": "constellation", "ref": "Aur", "name": "Auriga", "time": "23:40", "optics": "naked-eye"},
        # a mag ~5.9 star, logged by eye under a Bortle 7 sky
        {"id": "d", "kind": "star", "ref": 98823, "name": "Upsilon Aquilae", "time": "19:10", "optics": "naked-eye"},
    ]}

    def test_flagged_and_set_aside(self):
        from skylogger.stats import session_stats
        lp = session_stats(self.SESSION)["light_pollution"]["overall"]
        flagged = {c["id"]: c for c in lp["check"]}
        self.assertIn("d", flagged)
        self.assertNotIn("a", flagged)

    def test_logged_with_a_telescope_it_is_fine(self):
        from skylogger.stats import session_stats
        sess = dict(self.SESSION, items=[dict(i, optics="telescope", aperture_mm=76) if i["id"] == "d" else i
                                         for i in self.SESSION["items"]])
        self.assertEqual(session_stats(sess)["light_pollution"]["overall"]["check"], [])


class AvailabilityTests(unittest.TestCase):
    """'Visible objects you logged' counts what that night's dark sky offered, well placed."""

    BASE = {"date": "2026-12-04", "lat": 10.0, "lon": 0.0, "tz": 0.0, "bortle": 7}

    def test_whole_night_whatever_time_you_logged(self):
        from skylogger.stats import session_stats
        early = [{"id": "a", "kind": "constellation", "ref": "Peg", "name": "Pegasus", "time": "19:00"}]
        late = [{"id": "b", "kind": "planet", "ref": "jupiter", "name": "Jupiter", "time": "02:00"}]
        a = session_stats(dict(self.BASE, items=early))["visible_logged"]["available"]
        b = session_stats(dict(self.BASE, items=late))["visible_logged"]["available"]
        self.assertEqual(a, b)

    def test_objects_must_be_well_placed_in_the_dark(self):
        from datetime import timedelta
        from skylogger.astro import compute_sky
        from skylogger.stats import AVAIL_ALT, AVAIL_SUN_ALT, _sun_alt, night_to_utc, session_stats
        r = session_stats(dict(self.BASE, items=[{"id": "a", "kind": "constellation", "ref": "Peg",
                                                   "name": "Pegasus", "time": "19:00"}]))
        stars = set({c["kind"]: c for c in r["categories"]}["star"]["avail_names"])
        noon = night_to_utc(self.BASE["date"], "12:00", 0.0)
        best = {}
        for k in range(0, 24 * 60 + 1, 20):
            t = noon + timedelta(minutes=k)
            if _sun_alt(t, 10.0, 0.0) >= AVAIL_SUN_ALT:
                continue
            for s in compute_sky(10.0, 0.0, t, 7)["stars"]:
                if s["mag"] <= 2:
                    best[str(s["hip"])] = max(best.get(str(s["hip"]), -90), s["alt"])
        for hip in stars:
            self.assertGreaterEqual(best[hip], AVAIL_ALT)
        self.assertTrue(stars)


if __name__ == "__main__":
    unittest.main()
