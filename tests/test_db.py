import json
import tempfile
import threading
import unittest
from pathlib import Path

from skylogger.db import Store, new_id

META = {"date": "2026-11-28", "place": "Test site", "lat": 34.15, "lon": 77.58, "tz": 5.5, "bortle": 5}


def item(kind, ref, name, optics="naked-eye", **kw):
    d = dict(kind=kind, ref=ref, name=name, time="21:00", utc="2026-11-28T15:30:00Z", optics=optics)
    d.update(kw)
    return d


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.store = Store(self.dir / "skylog.db")

    def tearDown(self):
        self.store.db.close()
        self.tmp.cleanup()

    def test_two_tabs_cannot_overwrite_each_other(self):
        """The old bug: two open pages each saving their own copy of the night."""
        sid = new_id()
        # tab A and tab B both add different objects to the same night
        self.store.upsert_item(new_id(), sid, item("planet", "jupiter", "Jupiter"), META)
        self.store.upsert_item(new_id(), sid, item("dso", "M45", "Pleiades"), META)
        # tab A edits a note on the night, tab B edits seeing: neither wipes the other
        self.store.upsert_session(sid, {"notes": "clear and cold"})
        self.store.upsert_session(sid, {"seeing": 4})
        s = self.store.get_session(sid)
        self.assertEqual({i["name"] for i in s["items"]}, {"Jupiter", "Pleiades"})
        self.assertEqual((s["notes"], s["seeing"]), ("clear and cold", 4))

    def test_two_tabs_starting_the_same_night_share_one_session(self):
        a, b = new_id(), new_id()   # each tab generated its own id for "tonight"
        self.store.upsert_item(new_id(), a, item("dso", "M45", "Pleiades"), META)
        j = self.store.upsert_item(new_id(), b, item("dso", "M42", "Orion Nebula"), META)
        self.assertEqual(j["session_id"], a)                  # tab B is pointed at tab A's night
        self.store.upsert_session(b, {"seeing": 4})            # later writes via B's id land there too
        s = self.store.get_session(b)
        self.assertEqual(s["id"], a)
        self.assertEqual({i["name"] for i in s["items"]}, {"Pleiades", "Orion Nebula"})
        self.assertEqual(s["seeing"], 4)
        self.assertEqual(len(self.store.list_sessions()), 1)
        # a different site on the same night is a different session
        far = dict(META, lat=10.0, lon=10.0)
        self.store.upsert_item(new_id(), new_id(), item("star", 1, "x"), far)
        self.assertEqual(len(self.store.list_sessions()), 2)

    def test_concurrent_writes_all_survive(self):
        sid = new_id()
        self.store.upsert_session(sid, META)
        def add(n):
            for k in range(25):
                self.store.upsert_item(new_id(), sid, item("star", 1000 * n + k, f"star {n}-{k}"))
        threads = [threading.Thread(target=add, args=(n,)) for n in range(4)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(len(self.store.get_session(sid)["items"]), 100)

    def test_upsert_is_idempotent(self):
        sid, iid = new_id(), new_id()
        for _ in range(3):   # e.g. a retried request
            self.store.upsert_item(iid, sid, item("star", 32349, "Sirius"), META)
        self.assertEqual(len(self.store.get_session(sid)["items"]), 1)

    def test_legacy_whole_session_save_only_merges(self):
        sid = new_id()
        self.store.upsert_item(new_id(), sid, item("planet", "saturn", "Saturn"), META)
        # an old page sends a stale copy of the night without Saturn
        stale = dict(META, id=sid, items=[item("star", 24436, "Rigel")])
        merged = self.store.merge_legacy_session(stale)
        self.assertEqual({i["name"] for i in merged["items"]}, {"Saturn", "Rigel"})

    def test_remove_and_restore(self):
        sid, iid = new_id(), new_id()
        self.store.upsert_item(iid, sid, item("dso", "M31", "Andromeda Galaxy"), META)
        self.store.set_item_deleted(iid)
        self.assertEqual(self.store.get_session(sid)["items"], [])
        self.assertEqual([i["id"] for i in self.store.removed_items(sid)], [iid])
        self.store.set_item_deleted(iid, False)
        self.assertEqual(len(self.store.get_session(sid)["items"]), 1)
        # deleting a whole night is also reversible
        self.store.set_session_deleted(sid)
        self.assertEqual(self.store.list_sessions(), [])
        self.store.set_session_deleted(sid, False)
        self.assertEqual(len(self.store.list_sessions()), 1)

    def test_every_change_is_in_the_event_log(self):
        sid, iid = new_id(), new_id()
        self.store.upsert_item(iid, sid, item("star", 32349, "Sirius"), META)
        self.store.upsert_item(iid, sid, {"notes": "twinkling"})
        self.store.set_item_deleted(iid)
        actions = [r["action"] for r in self.store.db.execute(
            "SELECT action FROM events WHERE entity='observation' ORDER BY seq")]
        self.assertEqual(actions, ["create", "update", "delete"])

    def test_same_object_with_different_optics(self):
        sid = new_id()
        self.store.upsert_item(new_id(), sid, item("dso", "M31", "Andromeda Galaxy"), META)
        self.store.upsert_item(new_id(), sid, item("dso", "M31", "Andromeda Galaxy", "binoculars", aperture_mm=50), META)
        optics = sorted(i["optics"] for i in self.store.get_session(sid)["items"])
        self.assertEqual(optics, ["binoculars", "naked-eye"])

    def test_migrates_old_json_and_keeps_it(self):
        old = [dict(META, id="abc123", created="2026-11-28T15:00:00+00:00",
                    items=[item("star", 32349, "Sirius"), item("planet", "jupiter", "Jupiter")])]
        f = self.dir / "observations.json"
        f.write_text(json.dumps(old))
        self.assertEqual(self.store.migrate_json(f), 2)
        self.assertFalse(f.exists())
        self.assertTrue((self.dir / "observations.json.pre-sqlite-backup").exists())
        s = self.store.get_session("abc123")
        self.assertEqual(len(s["items"]), 2)
        self.assertEqual(s["items"][0]["optics"], "naked-eye")
        # running it again does nothing
        self.assertEqual(self.store.migrate_json(f), 0)
        # an old version writes the file again later: merged in, nothing duplicated or lost
        again = [dict(META, id="abc123", items=[item("star", 32349, "Sirius"), item("dso", "M45", "Pleiades")])]
        f.write_text(json.dumps(again))
        self.store.migrate_json(f)
        self.assertFalse(f.exists())
        self.assertEqual(sorted(i["name"] for i in self.store.get_session("abc123")["items"]),
                         ["Jupiter", "Pleiades", "Sirius"])


class BrowseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "skylog.db")
        a, b = new_id(), new_id()
        self.store.upsert_item(new_id(), a, item("star", 32349, "Sirius", mag=-1.4, con="CMa"), META)
        self.store.upsert_item(new_id(), a, item("dso", "M42", "Orion Nebula", "binoculars", aperture_mm=50, mag=4.0, con="Ori"), META)
        self.store.upsert_item(new_id(), a, item("constellation", "Ori", "Orion"), META)
        other = dict(META, date="2026-11-19", place="Other site", lat=10.0, lon=10.0)
        self.store.upsert_item(new_id(), b, item("planet", "jupiter", "Jupiter", mag=-2.5, notes="bright!"), other)

    def tearDown(self):
        self.store.db.close(); self.tmp.cleanup()

    def names(self, **f):
        return [r["name"] for r in self.store.query_observations(f)["rows"]]

    def test_filters(self):
        self.assertEqual(len(self.names()), 4)
        self.assertEqual(self.names(kind="dso"), ["Orion Nebula"])
        self.assertEqual(self.names(optics="binoculars"), ["Orion Nebula"])
        self.assertEqual(sorted(self.names(con="Ori")), ["Orion", "Orion Nebula"])   # constellation itself + objects in it
        self.assertEqual(self.names(place="Other site"), ["Jupiter"])
        self.assertEqual(self.names(q="bright"), ["Jupiter"])                        # notes are searched
        self.assertEqual(self.names(q="M 42"), ["Orion Nebula"])                     # catalogue id, spaces ignored
        self.assertNotIn("Jupiter", self.names(date_from="2026-11-20"))
        self.assertEqual(self.names(date_to="2026-11-20"), ["Jupiter"])

    def test_refs_cover_every_page(self):
        # the sky map marks every filtered object, not just the page of rows shown
        res = self.store.query_observations({"limit": 1})
        self.assertEqual(len(res["rows"]), 1)
        self.assertEqual(sorted(res["refs"]), ["constellation:Ori", "dso:M42", "planet:jupiter", "star:32349"])
        self.assertEqual(self.store.query_observations({"optics": "binoculars"})["refs"], ["dso:M42"])

    def test_sorting(self):
        self.assertEqual(self.names(sort="mag", dir="asc")[:3], ["Jupiter", "Sirius", "Orion Nebula"])
        self.assertEqual(self.names(sort="name", dir="asc"), ["Jupiter", "Orion", "Orion Nebula", "Sirius"])
        self.assertEqual(self.names(sort="date", dir="asc")[0], "Jupiter")

    def test_paging_and_facets(self):
        res = self.store.query_observations({"limit": 2, "offset": 2, "sort": "name", "dir": "asc"})
        self.assertEqual(res["total"], 4)
        self.assertEqual([r["name"] for r in res["rows"]], ["Orion Nebula", "Sirius"])
        self.assertEqual(res["facets"]["places"], ["Other site", "Test site"])
        self.assertIn("Ori", res["facets"]["cons"])

    def test_sql_injection_is_harmless(self):
        self.assertEqual(self.names(q="'; DROP TABLE observations; --"), [])
        self.assertEqual(len(self.names(sort="name; DROP TABLE x")), 4)   # unknown sort -> default
        self.assertEqual(len(self.names()), 4)

    def test_bulk(self):
        ids = [r["id"] for r in self.store.query_observations({"kind": "star"})["rows"] +
               self.store.query_observations({"kind": "planet"})["rows"]]
        self.store.bulk(ids, "update", {"optics": "telescope", "aperture_mm": 200})
        self.assertEqual(sorted(self.names(optics="telescope")), ["Jupiter", "Sirius"])
        self.store.bulk(ids, "delete")
        self.assertEqual(len(self.names()), 2)
        self.assertEqual(sorted(self.names(status="removed")), ["Jupiter", "Sirius"])
        self.assertEqual(len(self.names(status="all")), 4)
        self.store.bulk(ids, "restore")
        self.assertEqual(len(self.names()), 4)
        with self.assertRaises(ValueError):
            self.store.bulk(ids, "drop")


class FilteredStatsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "skylog.db")
        n1, n2 = new_id(), new_id()
        night1 = dict(META, date="2026-11-19")
        night2 = dict(META, date="2026-11-20")
        for sid, meta in ((n1, night1), (n2, night2)):   # Sirius logged on both nights
            self.store.upsert_item(new_id(), sid, item("star", 32349, "Sirius", utc=None, time="23:00"), meta)
        self.store.upsert_item(new_id(), n1, item("dso", "M45", "Pleiades", time="22:00", utc=None), night1)
        self.store.upsert_item(new_id(), n2, item("dso", "M31", "Andromeda Galaxy", "binoculars", aperture_mm=50, time="22:00", utc=None), night2)

    def tearDown(self):
        self.store.db.close(); self.tmp.cleanup()

    def test_stats_follow_filters(self):
        from skylogger.stats import multi_session_stats
        everything = multi_session_stats(self.store.sessions_for_filters({}))
        self.assertEqual(everything["n_nights"], 2)
        self.assertEqual(everything["total"], 4)
        self.assertEqual(everything["distinct"], 3)                  # Sirius counted once
        self.assertEqual(len(everything["light_pollution"]["nights"]), 2)
        one = multi_session_stats(self.store.sessions_for_filters({"optics": "binoculars"}))
        self.assertEqual((one["n_nights"], one["total"]), (1, 1))
        self.assertTrue(one["single"])
        self.assertGreaterEqual(everything["coverage"]["pct_up"], one["coverage"]["pct_up"])   # union covers more
        self.assertTrue(multi_session_stats(self.store.sessions_for_filters({"kind": "planet"}))["empty"])

    def test_seen_summary_for_checklist(self):
        seen = self.store.seen_summary()
        self.assertEqual(seen["star:32349"]["times"], 2)
        self.assertEqual(seen["star:32349"]["first"], "2026-11-19")
        self.assertEqual(seen["dso:M31"]["optics"], ["binoculars"])


if __name__ == "__main__":
    unittest.main()
