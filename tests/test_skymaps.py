import re
import unittest
import zlib

from skylogger import skymaps
from skylogger.paths import FONTS
from skylogger.pdf import Document

SITE = {"lat": 10.0, "lon": 0.0, "tz": 0.0, "place": "Test site"}


def pdf_objects_ok(data):
    """Every xref offset points at the object it claims to (a broken writer gets this wrong first)."""
    start = int(re.search(rb"startxref\n(\d+)", data).group(1))
    table = data[start:].split(b"trailer")[0].split(b"\n")[2:]
    for i, line in enumerate(l for l in table if l.strip()):
        off, _gen, kind = line.split()
        if kind == b"n" and not data[int(off):].startswith(f"{i} 0 obj".encode()):
            return False
    return True


class PdfWriterTests(unittest.TestCase):
    def test_text_width_and_structure(self):
        d = Document("t", {"regular": FONTS / "Lato-Regular.ttf"})
        p = d.page(300, 200)
        w = p.text(10, 50, "Vega α Lyr", size=10)
        self.assertAlmostEqual(w, p.text_width("Vega α Lyr", size=10))
        self.assertGreater(w, 30)
        p.text(10, 80, "SPACED", size=8, spacing=1)
        p.text(10, 100, "normal", size=8)
        data = d.output()
        self.assertTrue(data.startswith(b"%PDF-1.7") and data.rstrip().endswith(b"%%EOF"))
        self.assertTrue(pdf_objects_ok(data))
        # letter spacing must be reset for the next text (it persists in the PDF graphics state)
        content = zlib.decompress(re.search(rb"stream\n(.*?)\nendstream", data, re.S).group(1)).decode()
        self.assertIn("0 Tc", content.split("SPACED")[0] if "SPACED" in content else content.split("1 Tc")[1])

    def test_wrap_and_fit(self):
        d = Document("t", {"regular": FONTS / "Lato-Regular.ttf"})
        p = d.page(300, 200)
        lines = p.wrap("the quick brown fox jumps over the lazy dog " * 4, 120, size=9)
        self.assertGreater(len(lines), 2)
        self.assertTrue(all(p.text_width(l, size=9) <= 120 for l in lines))
        self.assertLessEqual(p.text_width(p.fit("A very long object name indeed", 60, size=9), size=9), 60)


class SkymapTests(unittest.TestCase):
    def test_defaults(self):
        o = skymaps.normalize({})
        self.assertEqual(o["hours"], [20, 22, 0])
        self.assertEqual(o["bortle"], 5)
        self.assertEqual(o["months"], list(range(1, 13)))
        o = skymaps.normalize({"hours": [0, 21, 21], "bortle": 99, "months": [13, 2]})
        self.assertEqual(len(set(o["hours"])), 3)
        self.assertEqual(o["bortle"], 9)
        self.assertEqual(o["months"], [2])

    def test_month_targets(self):
        o = skymaps.normalize(dict(SITE, year=2027))
        plan = skymaps.month_plan(o, 1, frozenset({"star:32349"}))
        by = {t["key"]: t for t in plan["targets"]}
        # January evenings from 10°N: Orion is up, Sirius is a naked-eye target and already logged
        self.assertEqual(by["star:32349"]["optics"], "naked-eye")
        self.assertTrue(by["star:32349"]["seen"])
        self.assertEqual(by["dso:M42"]["optics"], "naked-eye")
        # every target is visible under the chosen sky with its optics, at a decent altitude
        for t in plan["targets"]:
            self.assertGreaterEqual(t["max_bortle"], o["bortle"])
            self.assertGreaterEqual(t["best_alt"], skymaps.PLANET_MIN_ALT)
        # a faint galaxy needs at least binoculars; the summer Milky Way globular M22 is not up at all
        self.assertIn(by.get("dso:M81", {}).get("optics"), ("binoculars", "telescope"))
        self.assertNotIn("dso:M22", by)
        self.assertIn("Orion", [c["name"] for c in plan["constellations"]])
        self.assertTrue(plan["new_moons"] and plan["full_moons"])

    def test_darker_sky_finds_more(self):
        bright = skymaps.month_plan(skymaps.normalize(dict(SITE, year=2027, bortle=8)), 3)
        dark = skymaps.month_plan(skymaps.normalize(dict(SITE, year=2027, bortle=2)), 3)
        count = lambda p, k: sum(1 for t in p["targets"] if t["optics"] == k)
        self.assertGreater(count(dark, "naked-eye"), count(bright, "naked-eye"))
        self.assertTrue(bright["stretch"])          # some targets need a darker sky than Bortle 8

    def test_atlas_pdf(self):
        pdf, o = skymaps.build_atlas(dict(SITE, year=2027, months=[1, 7]))
        self.assertTrue(pdf.startswith(b"%PDF"))
        self.assertTrue(pdf_objects_ok(pdf))
        self.assertEqual(len(re.findall(rb"/Type /Page\b", pdf)), 1 + 2 * 4)   # cover + (plan + 3 maps) per month
        self.assertLess(len(pdf), 600_000)
        self.assertEqual(skymaps.filename(o), "Skylog-sky-maps-2027-Jan-Jul-Test-site.pdf")


if __name__ == "__main__":
    unittest.main()
