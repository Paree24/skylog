"""SQLite storage for observing sessions and observations.

Design goals (nothing you log can be lost):
* every observation is its own row with a client-generated id, so adding is an
  idempotent insert and edits touch only the fields that changed;
* nothing is ever replaced wholesale and nothing is hard-deleted: removing an
  observation or a night only sets ``deleted_at`` and can be undone;
* every change is also appended to the ``events`` table (an audit trail).
"""
import json
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .names import greek_words

SESSION_FIELDS = ("date", "place", "lat", "lon", "tz", "bortle", "limit_mag",
                  "seeing", "transparency", "notes", "start", "end")
ITEM_FIELDS = ("kind", "ref", "name", "time", "utc", "alt", "az", "mag", "con", "desig",
               "type", "seen_with", "optics", "aperture_mm", "notes")
OPTICS = ("naked-eye", "binoculars", "telescope")

# API field -> column (``start``/``end`` are awkward as SQL identifiers)
_SCOL = {f: f for f in SESSION_FIELDS} | {"start": "start_time", "end": "end_time"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    place TEXT, lat REAL, lon REAL, tz REAL, bortle INTEGER, limit_mag REAL,
    seeing INTEGER NOT NULL DEFAULT 0, transparency INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '', start_time TEXT NOT NULL DEFAULT '', end_time TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL, updated TEXT NOT NULL, deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS observations (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    kind TEXT NOT NULL, ref TEXT NOT NULL, name TEXT,
    time TEXT, utc TEXT, alt REAL, az REAL, mag REAL, con TEXT, desig TEXT, type TEXT, seen_with TEXT,
    optics TEXT NOT NULL DEFAULT 'naked-eye', aperture_mm REAL,
    notes TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL, updated TEXT NOT NULL, deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS observations_session ON observations(session_id);
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL, action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT NOT NULL, data TEXT
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
-- a page that starts a night another page already started gets pointed at the existing one
CREATE TABLE IF NOT EXISTS session_alias (alias TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES sessions(id));
"""
SAME_SITE_DEG = 0.5   # same night + within this many degrees = the same observing session


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def new_id():
    return uuid.uuid4().hex


def _clean_session_fields(fields):
    out = {}
    for k in SESSION_FIELDS:
        if k in fields:
            v = fields[k]
            if k in ("lat", "lon", "tz", "limit_mag") and v is not None:
                v = float(v)
            elif k in ("bortle", "seeing", "transparency") and v is not None:
                v = int(v)
            elif v is None and k in ("notes", "start", "end"):
                v = ""
            out[k] = v
    return out


def _clean_item_fields(fields):
    out = {k: fields[k] for k in ITEM_FIELDS if k in fields}
    if "ref" in out:
        out["ref"] = str(out["ref"])
    if "optics" in out and out["optics"] not in OPTICS:
        out["optics"] = "naked-eye"
    if "aperture_mm" in out and out["aperture_mm"] not in (None, ""):
        out["aperture_mm"] = float(out["aperture_mm"])
    elif "aperture_mm" in out:
        out["aperture_mm"] = None
    if out.get("notes") is None and "notes" in out:
        out["notes"] = ""
    return out


class Store:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(str(self.path), check_same_thread=False, timeout=10)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(SCHEMA)
        self.db.commit()

    # ------------------------------------------------------------ helpers
    def _event(self, action, entity, entity_id, data=None):
        self.db.execute("INSERT INTO events(at, action, entity, entity_id, data) VALUES (?,?,?,?,?)",
                        (now(), action, entity, entity_id, json.dumps(data, ensure_ascii=False) if data else None))

    @staticmethod
    def _session_row(r):
        s = {k: r[_SCOL[k]] for k in SESSION_FIELDS}
        s.update(id=r["id"], created=r["created"], updated=r["updated"])
        if r["deleted_at"]:
            s["deleted_at"] = r["deleted_at"]
        return s

    @staticmethod
    def _item_row(r):
        it = {k: r[k] for k in ITEM_FIELDS}
        it.update(id=r["id"], session_id=r["session_id"], created=r["created"], updated=r["updated"])
        if it["kind"] == "star" and str(it["ref"]).isdigit():
            it["ref"] = int(it["ref"])
        it["name"] = greek_words(it.get("name"))     # older entries were saved as "γ Ari": show "Gamma Arietis"
        if r["deleted_at"]:
            it["deleted_at"] = r["deleted_at"]
        return it

    def _session_exists(self, sid):
        return self.db.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone() is not None

    def resolve(self, sid):
        """Map an alias (a duplicate id some page generated) to the real session id."""
        r = self.db.execute("SELECT id FROM session_alias WHERE alias=?", (sid,)).fetchone()
        return r["id"] if r else sid

    def _matching_session(self, f):
        """An existing, non-deleted session for the same night at (nearly) the same site."""
        if not f.get("date") or f.get("lat") is None or f.get("lon") is None:
            return None
        r = self.db.execute(
            "SELECT id FROM sessions WHERE date=? AND deleted_at IS NULL AND abs(lat-?)<? AND abs(lon-?)<? "
            "ORDER BY created LIMIT 1", (f["date"], f["lat"], SAME_SITE_DEG, f["lon"], SAME_SITE_DEG)).fetchone()
        return r["id"] if r else None

    # ----------------------------------------------------------- sessions
    def upsert_session(self, sid, fields):
        """Create the session if it is new, otherwise update only the given fields.

        If another page already created a session for the same night and site, the new
        id becomes an alias of that one instead of splitting the night in two.
        """
        f = _clean_session_fields(fields)
        with self.lock:
            t = now()
            sid = self.resolve(sid)
            if not self._session_exists(sid):
                match = self._matching_session(f)
                if match:
                    self.db.execute("INSERT OR REPLACE INTO session_alias(alias, id) VALUES (?,?)", (sid, match))
                    self._event("alias", "session", sid, {"id": match})
                    sid = match
            if not self._session_exists(sid):
                if not f.get("date"):
                    raise ValueError("a new session needs a date")
                cols = ["id", "created", "updated"] + [_SCOL[k] for k in f]
                self.db.execute(f"INSERT INTO sessions({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                                [sid, fields.get("created") or t, t] + list(f.values()))
                self._event("create", "session", sid, f)
            elif f:
                sets = ", ".join(f"{_SCOL[k]}=?" for k in f)
                self.db.execute(f"UPDATE sessions SET {sets}, updated=? WHERE id=?", list(f.values()) + [t, sid])
                self._event("update", "session", sid, f)
            self.db.commit()
            return self.get_session(sid)

    def set_session_deleted(self, sid, deleted=True):
        with self.lock:
            sid = self.resolve(sid)
            self.db.execute("UPDATE sessions SET deleted_at=?, updated=? WHERE id=?",
                            (now() if deleted else None, now(), sid))
            self._event("delete" if deleted else "restore", "session", sid)
            self.db.commit()

    def get_session(self, sid, with_items=True):
        sid = self.resolve(sid)
        r = self.db.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
        if not r:
            return None
        s = self._session_row(r)
        if with_items:
            s["items"] = [self._item_row(i) for i in self.db.execute(
                "SELECT * FROM observations WHERE session_id=? AND deleted_at IS NULL ORDER BY created, rowid", (sid,))]
        return s

    def list_sessions(self, deleted=False):
        with self.lock:
            q = "SELECT * FROM sessions WHERE deleted_at IS " + ("NOT NULL" if deleted else "NULL") + \
                " ORDER BY date DESC, created DESC"
            rows = self.db.execute(q).fetchall()
            items = {}
            for i in self.db.execute("SELECT * FROM observations WHERE deleted_at IS NULL ORDER BY created, rowid"):
                items.setdefault(i["session_id"], []).append(self._item_row(i))
            out = []
            for r in rows:
                s = self._session_row(r)
                s["items"] = items.get(r["id"], [])
                out.append(s)
            return out

    # ------------------------------------------------------- observations
    def upsert_item(self, iid, session_id, fields, session_meta=None):
        """Insert an observation (idempotent by id) or update only the given fields."""
        f = _clean_item_fields(fields)
        with self.lock:
            session_id = self.resolve(session_id)
            if not self._session_exists(session_id):
                session_id = self.upsert_session(session_id, session_meta or {})["id"]   # may join an existing night
            t = now()
            row = self.db.execute("SELECT session_id FROM observations WHERE id=?", (iid,)).fetchone()
            if row is None:
                if not f.get("kind") or f.get("ref") in (None, ""):
                    raise ValueError("a new observation needs kind and ref")
                f.setdefault("optics", "naked-eye")
                cols = ["id", "session_id", "created", "updated"] + list(f)
                self.db.execute(f"INSERT INTO observations({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                                [iid, session_id, fields.get("created") or t, t] + list(f.values()))
                self._event("create", "observation", iid, dict(f, session_id=session_id))
            elif f:
                sets = ", ".join(f"{k}=?" for k in f)
                self.db.execute(f"UPDATE observations SET {sets}, updated=? WHERE id=?", list(f.values()) + [t, iid])
                self._event("update", "observation", iid, f)
            self.db.execute("UPDATE sessions SET updated=? WHERE id=?", (t, session_id))
            self.db.commit()
            return self._item_row(self.db.execute("SELECT * FROM observations WHERE id=?", (iid,)).fetchone())

    def set_item_deleted(self, iid, deleted=True):
        with self.lock:
            self.db.execute("UPDATE observations SET deleted_at=?, updated=? WHERE id=?",
                            (now() if deleted else None, now(), iid))
            self._event("delete" if deleted else "restore", "observation", iid)
            self.db.commit()
            r = self.db.execute("SELECT * FROM observations WHERE id=?", (iid,)).fetchone()
            return self._item_row(r) if r else None

    def removed_items(self, session_id):
        with self.lock:
            return [self._item_row(r) for r in self.db.execute(
                "SELECT * FROM observations WHERE session_id=? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC",
                (self.resolve(session_id),))]

    # ------------------------------------------------------- browse / bulk
    SORTS = {
        # by night, then grouped by type (as the Log shows them), newest entry first within each group
        "date": "s.date {d}, CASE o.kind WHEN 'planet' THEN 0 WHEN 'dso' THEN 1 WHEN 'constellation' THEN 2 ELSE 3 END, "
                "o.created DESC, o.rowid DESC",
        "time": "((CAST(substr(o.time,1,2) AS INTEGER)+12)%24)*60+CAST(substr(o.time,4,2) AS INTEGER) {d}, s.date {d}",
        "name": "o.name COLLATE NOCASE {d}", "kind": "o.kind {d}, o.name COLLATE NOCASE", "mag": "o.mag IS NULL, o.mag {d}",
        "optics": "o.optics {d}, o.aperture_mm {d}", "place": "s.place COLLATE NOCASE {d}, s.date DESC",
        "con": "COALESCE(NULLIF(o.con,''), CASE WHEN o.kind='constellation' THEN o.ref END) {d}", "created": "o.created {d}",
    }

    def _filters(self, f):
        where, args = ["s.deleted_at IS NULL"], []
        status = f.get("status", "active")
        if status == "active":
            where.append("o.deleted_at IS NULL")
        elif status == "removed":
            where.append("o.deleted_at IS NOT NULL")
        if f.get("q"):
            where.append("(o.name LIKE ? OR o.notes LIKE ? OR o.desig LIKE ? OR replace(o.ref,' ','') LIKE replace(?,' ',''))")
            like = f"%{f['q']}%"
            args += [like, like, like, like]
        for col, key in (("o.kind", "kind"), ("o.optics", "optics"), ("s.place", "place")):
            if f.get(key):
                where.append(f"{col} = ?"); args.append(f[key])
        if f.get("con"):
            where.append("(o.con = ? OR (o.kind = 'constellation' AND o.ref = ?))"); args += [f["con"], f["con"]]
        if f.get("date_from"):
            where.append("s.date >= ?"); args.append(f["date_from"])
        if f.get("date_to"):
            where.append("s.date <= ?"); args.append(f["date_to"])
        if f.get("session"):
            where.append("s.id = ?"); args.append(self.resolve(f["session"]))
        return " AND ".join(where), args

    def query_observations(self, f):
        """All observations across nights, filtered, sorted and paged (for the database view)."""
        with self.lock:
            where, args = self._filters(f)
            base = f"FROM observations o JOIN sessions s ON s.id = o.session_id WHERE {where}"
            d = "ASC" if str(f.get("dir", "desc")).lower() == "asc" else "DESC"
            order = self.SORTS.get(f.get("sort") or "date", self.SORTS["date"]).format(d=d)
            limit = max(1, min(int(f.get("limit") or 100), 1_000_000 if f.get("all") else 5000))
            offset = max(0, int(f.get("offset") or 0))
            total = self.db.execute(f"SELECT count(*) {base}", args).fetchone()[0]
            rows = []
            for r in self.db.execute(
                    f"SELECT o.*, s.date AS s_date, s.place AS s_place, s.bortle AS s_bortle {base} "
                    f"ORDER BY {order}, o.rowid LIMIT ? OFFSET ?", args + [limit, offset]):
                it = self._item_row(r)
                it.update(date=r["s_date"], place=r["s_place"], bortle=r["s_bortle"])
                rows.append(it)
            by_kind = dict(self.db.execute(f"SELECT o.kind, count(*) {base} GROUP BY o.kind", args).fetchall())
            # every distinct object matching the filter (all pages) — what the sky map marks as logged
            refs = [f"{k}:{r}" for (k, r) in self.db.execute(f"SELECT DISTINCT o.kind, o.ref {base}", args)]
            # facet values for the filter menus (from everything, not just this page)
            facets = {
                "places": [p for (p,) in self.db.execute(
                    "SELECT DISTINCT place FROM sessions WHERE deleted_at IS NULL AND place IS NOT NULL ORDER BY place COLLATE NOCASE")],
                "cons": sorted({c for (c,) in self.db.execute(
                    "SELECT DISTINCT CASE WHEN kind='constellation' THEN ref ELSE con END FROM observations") if c}),
                "dates": [d for (d,) in self.db.execute(
                    "SELECT DISTINCT date FROM sessions WHERE deleted_at IS NULL ORDER BY date")],
            }
            counts = {
                "active": self.db.execute("SELECT count(*) FROM observations o JOIN sessions s ON s.id=o.session_id "
                                          "WHERE o.deleted_at IS NULL AND s.deleted_at IS NULL").fetchone()[0],
                "removed": self.db.execute("SELECT count(*) FROM observations o JOIN sessions s ON s.id=o.session_id "
                                           "WHERE o.deleted_at IS NOT NULL AND s.deleted_at IS NULL").fetchone()[0],
                "nights": self.db.execute("SELECT count(*) FROM sessions WHERE deleted_at IS NULL").fetchone()[0],
            }
            return {"total": total, "rows": rows, "by_kind": by_kind, "facets": facets, "counts": counts, "refs": refs,
                    "offset": offset, "limit": limit}

    def sessions_for_filters(self, f):
        """The filtered observations, grouped back into their nights (for statistics)."""
        res = self.query_observations(dict(f, all=1, limit=1_000_000, offset=0, status=f.get("status") or "active"))
        nights = {}
        for r in res["rows"]:
            if r["session_id"] not in nights:
                s = self.get_session(r["session_id"], with_items=False)
                if not s:
                    continue
                s["items"] = []
                nights[r["session_id"]] = s
            nights[r["session_id"]]["items"].append(r)
        return list(nights.values())

    def seen_summary(self):
        """For each object ever logged (active entries): first/last night, how many times, which optics."""
        with self.lock:
            out = {}
            for r in self.db.execute(
                    "SELECT o.kind, o.ref, min(s.date) AS first, max(s.date) AS last, count(*) AS n, "
                    "group_concat(DISTINCT o.optics) AS optics FROM observations o JOIN sessions s ON s.id=o.session_id "
                    "WHERE o.deleted_at IS NULL AND s.deleted_at IS NULL GROUP BY o.kind, o.ref"):
                out[f"{r['kind']}:{r['ref']}"] = {"first": r["first"], "last": r["last"], "times": r["n"],
                                                  "optics": sorted((r["optics"] or "").split(","))}
            return out

    def bulk(self, ids, action, fields=None):
        """Remove / restore / update several observations in one transaction."""
        ids = [str(i) for i in ids][:5000]
        with self.lock:
            t = now()
            if action in ("delete", "restore"):
                val = t if action == "delete" else None
                for iid in ids:
                    self.db.execute("UPDATE observations SET deleted_at=?, updated=? WHERE id=?", (val, t, iid))
                    self._event(action, "observation", iid, {"bulk": True})
            elif action == "update":
                f = {k: v for k, v in _clean_item_fields(fields or {}).items() if k in ("optics", "aperture_mm", "notes")}
                if not f:
                    raise ValueError("nothing to update")
                sets = ", ".join(f"{k}=?" for k in f)
                for iid in ids:
                    self.db.execute(f"UPDATE observations SET {sets}, updated=? WHERE id=?", list(f.values()) + [t, iid])
                    self._event("update", "observation", iid, dict(f, bulk=True))
            else:
                raise ValueError(f"unknown action {action!r}")
            self.db.commit()
            return {"ok": True, "count": len(ids)}

    # ------------------------------------------------ legacy whole-session
    def merge_legacy_session(self, sess):
        """Accept an old-style whole-session save without ever removing anything.

        New objects are added; objects already logged (same kind/ref/optics) only
        get their note filled in if it was empty. Metadata updates only non-empty fields.
        """
        with self.lock:
            sid = str(sess.get("id") or new_id())
            meta = {k: v for k, v in sess.items() if k in SESSION_FIELDS and v not in (None, "")}
            meta.setdefault("date", sess.get("date"))
            self.upsert_session(sid, meta)
            existing = {(i["kind"], str(i["ref"]), i["optics"]): i
                        for i in self.get_session(sid)["items"]}
            for it in sess.get("items", []):
                key = (it.get("kind"), str(it.get("ref")), it.get("optics") or "naked-eye")
                if key in existing:
                    if it.get("notes") and not existing[key]["notes"]:
                        self.upsert_item(existing[key]["id"], sid, {"notes": it["notes"]})
                    continue
                self.upsert_item(str(it.get("id") or new_id()), sid, it)
            return self.get_session(sid)

    # ------------------------------------------------------------ migration
    def migrate_json(self, json_file: Path):
        """One-time import of the old observations.json (the file is kept as a backup)."""
        with self.lock:
            if not json_file.exists():
                return 0
            done = self.db.execute("SELECT value FROM meta WHERE key='migrated_json'").fetchone()
            try:
                sessions = json.loads(json_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return 0
            if done:
                # an older Skylog wrote the JSON file again after the move: merge it in, never replace
                n = sum(len(s.get("items", [])) for s in sessions)
                for s in sessions:
                    self.merge_legacy_session(s)
                json_file.rename(json_file.with_name(f"{json_file.name}.merged-{now().replace(':', '')}"))
                return n
            n = 0
            for s in sessions:
                sid = str(s.get("id") or new_id())
                meta = {k: s.get(k) for k in SESSION_FIELDS if k in s}
                meta["created"] = s.get("created")
                self.upsert_session(sid, meta)
                for it in s.get("items", []):
                    self.upsert_item(str(it.get("id") or new_id()), sid, dict(it, created=it.get("utc")))
                    n += 1
            self.db.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('migrated_json', ?)", (now(),))
            self.db.commit()
        backup = json_file.with_name(json_file.name + ".pre-sqlite-backup")
        if not backup.exists():
            json_file.rename(backup)   # keep it, just out of the way
        return n
