"""A small vector PDF writer (standard library only).

Enough for printable star charts: lines, circles, polygons, clipping, and
text in embedded TrueType fonts (subset to the glyphs actually used, Unicode
via Identity-H, so any character the font has can be printed and copied).

Coordinates are in points with the origin at the TOP-LEFT of the page
(y grows downwards), which is easier for laying out pages.
"""
import struct
from pathlib import Path
import zlib

KAPPA = 0.5522847498


def _n(v):
    """Compact number formatting for content streams."""
    s = f"{v:.2f}"
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def _pdf_str(s):
    """A PDF text string (for metadata/bookmarks): UTF-16BE with BOM when needed."""
    try:
        b = s.encode("latin-1")
        return b"(" + b.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)") + b")"
    except UnicodeEncodeError:
        return b"<FEFF" + s.encode("utf-16-be").hex().upper().encode() + b">"


def _rgb(c):
    if isinstance(c, str):
        c = c.lstrip("#")
        if len(c) == 3:
            c = "".join(ch * 2 for ch in c)
        return tuple(int(c[i:i + 2], 16) / 255 for i in (0, 2, 4))
    return c


# ------------------------------------------------------------------ fonts

class TrueTypeFont:
    def __init__(self, path, name):
        self.name = name
        self.data = Path(path).read_bytes()
        d = self.data
        n = struct.unpack(">H", d[4:6])[0]
        self.tables = {}
        for i in range(n):
            tag, _cs, off, ln = struct.unpack(">4sLLL", d[12 + 16 * i:28 + 16 * i])
            self.tables[tag.decode("latin-1")] = (off, ln)
        head = self._t("head")
        self.upem = struct.unpack(">H", head[18:20])[0]
        self.bbox = struct.unpack(">hhhh", head[36:44])
        self.loc_long = struct.unpack(">h", head[50:52])[0] == 1
        hhea = self._t("hhea")
        self.ascent, self.descent = struct.unpack(">hh", hhea[4:8])
        n_hm = struct.unpack(">H", hhea[34:36])[0]
        self.num_glyphs = struct.unpack(">H", self._t("maxp")[4:6])[0]
        hmtx = self._t("hmtx")
        adv = [struct.unpack(">H", hmtx[4 * i:4 * i + 2])[0] for i in range(n_hm)]
        self.advances = adv + [adv[-1]] * (self.num_glyphs - n_hm)
        os2 = self._t("OS/2")
        ver = struct.unpack(">H", os2[0:2])[0]
        self.cap_height = struct.unpack(">h", os2[88:90])[0] if ver >= 2 and len(os2) >= 90 else self.ascent
        self.cmap = self._read_cmap()
        loca = self._t("loca")
        cnt = self.num_glyphs + 1
        self.loca = (list(struct.unpack(f">{cnt}L", loca[:4 * cnt])) if self.loc_long
                     else [x * 2 for x in struct.unpack(f">{cnt}H", loca[:2 * cnt])])
        self.used = {0: 0}          # gid -> unicode code point (0 for .notdef)
        self.obj = None

    def _t(self, tag):
        off, ln = self.tables[tag]
        return self.data[off:off + ln]

    def _read_cmap(self):
        cm = self._t("cmap")
        n = struct.unpack(">H", cm[2:4])[0]
        subs = {}
        for i in range(n):
            p, e, off = struct.unpack(">HHL", cm[4 + 8 * i:12 + 8 * i])
            subs[(p, e)] = off
        out = {}
        off = subs.get((3, 10)) or subs.get((3, 1)) or subs.get((0, 3)) or subs.get((0, 4))
        fmt = struct.unpack(">H", cm[off:off + 2])[0]
        if fmt == 4:
            segx2 = struct.unpack(">H", cm[off + 6:off + 8])[0]
            seg = segx2 // 2
            ends = struct.unpack(f">{seg}H", cm[off + 14:off + 14 + segx2])
            p = off + 16 + segx2
            starts = struct.unpack(f">{seg}H", cm[p:p + segx2])
            deltas = struct.unpack(f">{seg}h", cm[p + segx2:p + 2 * segx2])
            ro_pos = p + 2 * segx2
            ranges = struct.unpack(f">{seg}H", cm[ro_pos:ro_pos + segx2])
            for i in range(seg):
                for c in range(starts[i], ends[i] + 1):
                    if c == 0xFFFF:
                        continue
                    if ranges[i] == 0:
                        g = (c + deltas[i]) & 0xFFFF
                    else:
                        gp = ro_pos + 2 * i + ranges[i] + 2 * (c - starts[i])
                        g = struct.unpack(">H", cm[gp:gp + 2])[0]
                        if g:
                            g = (g + deltas[i]) & 0xFFFF
                    if g:
                        out[c] = g
        elif fmt == 12:
            ngroups = struct.unpack(">L", cm[off + 12:off + 16])[0]
            for i in range(ngroups):
                s, e, g = struct.unpack(">LLL", cm[off + 16 + 12 * i:off + 28 + 12 * i])
                for c in range(s, e + 1):
                    out[c] = g + c - s
        return out

    def glyphs(self, text):
        return [self.cmap.get(ord(ch), 0) for ch in text]

    def width(self, text, size):
        return sum(self.advances[g] for g in self.glyphs(text)) * size / self.upem

    def encode(self, text):
        gids = []
        for ch in text:
            g = self.cmap.get(ord(ch), 0)
            self.used.setdefault(g, ord(ch))
            gids.append(g)
        return "<" + "".join(f"{g:04X}" for g in gids) + ">"

    # ---- subsetting: keep glyph ids, empty every glyph we don't need
    def _components(self, gid):
        glyf_off = self.tables["glyf"][0]
        a, b = self.loca[gid], self.loca[gid + 1]
        if b - a < 10:
            return []
        g = self.data[glyf_off + a:glyf_off + b]
        if struct.unpack(">h", g[:2])[0] >= 0:
            return []
        out, p = [], 10
        while True:
            flags, comp = struct.unpack(">HH", g[p:p + 4])
            out.append(comp)
            p += 4 + (4 if flags & 1 else 2)
            p += 2 if flags & 8 else 4 if flags & 0x40 else 8 if flags & 0x80 else 0
            if not flags & 0x20:
                return out

    def subset(self):
        keep = set(self.used)
        todo = list(keep)
        while todo:
            for c in self._components(todo.pop()):
                if c not in keep:
                    keep.add(c)
                    todo.append(c)
        glyf_off = self.tables["glyf"][0]
        glyf, loca = bytearray(), []
        for gid in range(self.num_glyphs):
            loca.append(len(glyf))
            if gid in keep:
                glyf += self.data[glyf_off + self.loca[gid]:glyf_off + self.loca[gid + 1]]
                glyf += b"\0" * (-len(glyf) % 4)
        loca.append(len(glyf))
        head = bytearray(self._t("head"))
        head[8:12] = b"\0\0\0\0"                  # checkSumAdjustment (not needed for PDF embedding)
        head[50:52] = struct.pack(">h", 1)        # long loca
        tables = {"head": bytes(head), "hhea": self._t("hhea"), "maxp": self._t("maxp"),
                  "hmtx": self._t("hmtx"), "loca": struct.pack(f">{len(loca)}L", *loca), "glyf": bytes(glyf)}
        for t in ("cvt ", "fpgm", "prep"):
            if t in self.tables:
                tables[t] = self._t(t)
        tags = sorted(tables)
        n = len(tags)
        es = max(k for k in range(8) if 2 ** k <= n)
        out = bytearray(struct.pack(">LHHHH", 0x00010000, n, 16 * 2 ** es, es, 16 * n - 16 * 2 ** es))
        off = 12 + 16 * n
        body = bytearray()
        for tag in tags:
            data = tables[tag]
            padded = data + b"\0" * (-len(data) % 4)
            cs = sum(struct.unpack(f">{len(padded) // 4}L", padded)) & 0xFFFFFFFF
            out += struct.pack(">4sLLL", tag.encode("latin-1"), cs, off + len(body), len(data))
            body += padded
        return bytes(out + body)


# ------------------------------------------------------------------ pages

class Page:
    def __init__(self, doc, w, h):
        self.doc, self.w, self.h = doc, w, h
        self.ops = []
        self.fonts = set()
        self._fill = self._stroke = None
        self._lw = self._dash = None
        self._tc = 0

    def _y(self, y):
        return self.h - y

    # state
    def fill(self, c):
        c = _rgb(c)
        if c != self._fill:
            self.ops.append(f"{_n(c[0])} {_n(c[1])} {_n(c[2])} rg")
            self._fill = c
        return self

    def stroke(self, c, width=None, dash=None):
        c = _rgb(c)
        if c != self._stroke:
            self.ops.append(f"{_n(c[0])} {_n(c[1])} {_n(c[2])} RG")
            self._stroke = c
        if width is not None and width != self._lw:
            self.ops.append(f"{_n(width)} w")
            self._lw = width
        dash = tuple(dash or ())
        if dash != self._dash:
            self.ops.append(f"[{' '.join(_n(x) for x in dash)}] 0 d")
            self._dash = dash
        return self

    def save(self):
        self.ops.append("q")

    def restore(self):
        self.ops.append("Q")
        self._fill = self._stroke = self._lw = self._dash = None
        self._tc = None

    # paths
    def _circle_path(self, x, y, r):
        k = r * KAPPA
        Y = self._y(y)
        o = self.ops
        o.append(f"{_n(x + r)} {_n(Y)} m")
        o.append(f"{_n(x + r)} {_n(Y + k)} {_n(x + k)} {_n(Y + r)} {_n(x)} {_n(Y + r)} c")
        o.append(f"{_n(x - k)} {_n(Y + r)} {_n(x - r)} {_n(Y + k)} {_n(x - r)} {_n(Y)} c")
        o.append(f"{_n(x - r)} {_n(Y - k)} {_n(x - k)} {_n(Y - r)} {_n(x)} {_n(Y - r)} c")
        o.append(f"{_n(x + k)} {_n(Y - r)} {_n(x + r)} {_n(Y - k)} {_n(x + r)} {_n(Y)} c")

    def circle(self, x, y, r, fill=None, stroke=None, width=None, dash=None):
        if fill:
            self.fill(fill)
        if stroke:
            self.stroke(stroke, width, dash)
        self._circle_path(x, y, r)
        self.ops.append("B" if fill and stroke else "f" if fill else "S")

    def annulus(self, x, y, r_in, r_out, fill):
        """Fill the ring between two circles (even-odd rule)."""
        self.fill(fill)
        self._circle_path(x, y, r_out)
        self._circle_path(x, y, r_in)
        self.ops.append("f*")

    def polyline(self, pts, stroke, width=None, dash=None, close=False, fill=None):
        if len(pts) < 2:
            return
        if stroke:
            self.stroke(stroke, width, dash)
        if fill:
            self.fill(fill)
        o = self.ops
        o.append(f"{_n(pts[0][0])} {_n(self._y(pts[0][1]))} m")
        for x, y in pts[1:]:
            o.append(f"{_n(x)} {_n(self._y(y))} l")
        if fill and stroke:
            o.append("b")
        elif fill:
            o.append("h f")
        else:
            o.append("s" if close else "S")

    def lines(self, segs, stroke, width=None, dash=None):
        """Many separate segments [(x1,y1,x2,y2), ...] in one path."""
        if not segs:
            return
        self.stroke(stroke, width, dash)
        o = self.ops
        for x1, y1, x2, y2 in segs:
            o.append(f"{_n(x1)} {_n(self._y(y1))} m {_n(x2)} {_n(self._y(y2))} l")
        o.append("S")

    def dots(self, pts, fill):
        """Many filled dots [(x, y, r), ...]: zero-length round-capped strokes, grouped by size (compact)."""
        if not pts:
            return
        buckets = {}
        for x, y, r in pts:
            buckets.setdefault(round(r * 20) / 20, []).append((x, y))
        self.ops.append("1 J")
        for r, ps in sorted(buckets.items()):
            self.stroke(fill, 2 * r)
            self.ops.append(" ".join(f"{_n(x)} {_n(self._y(y))} m {_n(x)} {_n(self._y(y))} l" for x, y in ps) + " S")
        self.ops.append("0 J")

    def rect(self, x, y, w, h, fill=None, stroke=None, width=None, radius=0):
        if fill:
            self.fill(fill)
        if stroke:
            self.stroke(stroke, width)
        if radius:
            r = min(radius, w / 2, h / 2)
            k = r * KAPPA
            X, Y = x, self._y(y + h)
            o = self.ops
            o.append(f"{_n(X + r)} {_n(Y)} m {_n(X + w - r)} {_n(Y)} l")
            o.append(f"{_n(X + w - r + k)} {_n(Y)} {_n(X + w)} {_n(Y + r - k)} {_n(X + w)} {_n(Y + r)} c")
            o.append(f"{_n(X + w)} {_n(Y + h - r)} l")
            o.append(f"{_n(X + w)} {_n(Y + h - r + k)} {_n(X + w - r + k)} {_n(Y + h)} {_n(X + w - r)} {_n(Y + h)} c")
            o.append(f"{_n(X + r)} {_n(Y + h)} l")
            o.append(f"{_n(X + r - k)} {_n(Y + h)} {_n(X)} {_n(Y + h - r + k)} {_n(X)} {_n(Y + h - r)} c")
            o.append(f"{_n(X)} {_n(Y + r)} l")
            o.append(f"{_n(X)} {_n(Y + r - k)} {_n(X + r - k)} {_n(Y)} {_n(X + r)} {_n(Y)} c h")
        else:
            self.ops.append(f"{_n(x)} {_n(self._y(y + h))} {_n(w)} {_n(h)} re")
        self.ops.append("B" if fill and stroke else "f" if fill else "S")

    def clip_circle(self, x, y, r):
        self._circle_path(x, y, r)
        self.ops.append("W n")

    # text
    def text(self, x, y, s, font="regular", size=9, color="#000", align="left", halo=None, spacing=0):
        """Draw text with its BASELINE at y. `halo` = colour of an outline drawn behind it."""
        f = self.doc.fonts[font]
        self.fonts.add(font)
        w = self.text_width(s, font, size, spacing)
        if align == "center":
            x -= w / 2
        elif align == "right":
            x -= w
        enc = f.encode(s)
        # character spacing is part of the graphics state and persists: always (re)set it when it changes
        tc = f" {_n(spacing)} Tc" if spacing != self._tc else ""
        self._tc = spacing
        if halo:
            self.stroke(halo, size * 0.28)
            self.ops.append(f"BT /{font} {_n(size)} Tf{tc} 1 Tr 1 j {_n(x)} {_n(self._y(y))} Td {enc} Tj ET")
        self.fill(color)
        self.ops.append(f"BT /{font} {_n(size)} Tf{tc} 0 Tr {_n(x)} {_n(self._y(y))} Td {enc} Tj ET")
        return w

    def text_width(self, s, font="regular", size=9, spacing=0):
        return self.doc.fonts[font].width(s, size) + spacing * len(s)

    def wrap(self, s, width, font="regular", size=9):
        words, lines, cur = s.split(), [], ""
        for w in words:
            t = (cur + " " + w).strip()
            if self.text_width(t, font, size) <= width or not cur:
                cur = t
            else:
                lines.append(cur)
                cur = w
        if cur:
            lines.append(cur)
        return lines

    def fit(self, s, width, font="regular", size=9):
        """Truncate with an ellipsis so the text fits in `width`."""
        if self.text_width(s, font, size) <= width:
            return s
        while s and self.text_width(s + "…", font, size) > width:
            s = s[:-1]
        return s.rstrip() + "…"


class Document:
    def __init__(self, title="", fonts=None):
        self.title = title
        self.fonts = {k: TrueTypeFont(p, k) for k, p in (fonts or {}).items()}
        self.pages = []
        self.outline = []   # (title, page index)

    def page(self, w, h):
        p = Page(self, w, h)
        self.pages.append(p)
        return p

    def bookmark(self, title, page=None):
        self.outline.append((title, len(self.pages) - 1 if page is None else page))

    def output(self):
        objs = []        # index i holds object number i+1

        def reserve():
            objs.append(None)
            return len(objs)

        def put(num, body):
            objs[num - 1] = body

        def stream(dict_extra, data, compress=True):
            if compress:
                data = zlib.compress(data, 6)
                dict_extra += b" /Filter /FlateDecode"
            return b"<< " + dict_extra + b" /Length " + str(len(data)).encode() + b" >>\nstream\n" + data + b"\nendstream"

        catalog_n, pages_n = reserve(), reserve()
        font_n = {k: reserve() for k in self.fonts}
        page_ns = []
        for p in self.pages:
            content = "\n".join(p.ops).encode("latin-1")
            c_n = reserve()
            put(c_n, stream(b"", content))
            fonts = b" ".join(f"/{k} {font_n[k]} 0 R".encode() for k in sorted(p.fonts))
            pg_n = reserve()
            put(pg_n, (f"<< /Type /Page /Parent {pages_n} 0 R /MediaBox [0 0 {_n(p.w)} {_n(p.h)}] "
                       f"/Contents {c_n} 0 R /Resources << /Font << ").encode() + fonts + b" >> >> >>")
            page_ns.append(pg_n)
        put(pages_n, f"<< /Type /Pages /Kids [{' '.join(f'{n} 0 R' for n in page_ns)}] /Count {len(page_ns)} >>".encode())

        for k, f in self.fonts.items():
            sc = 1000 / f.upem
            tag = "".join(chr(65 + (sum(map(ord, k)) * 7 + i * 11) % 26) for i in range(6))   # subset prefix
            base = f"{tag}+{f.name}"
            ff = f.subset()
            ff_n = reserve()
            put(ff_n, stream(f"/Length1 {len(ff)}".encode(), ff))
            fd_n = reserve()
            bb = " ".join(_n(v * sc) for v in f.bbox)
            put(fd_n, (f"<< /Type /FontDescriptor /FontName /{base} /Flags 32 /FontBBox [{bb}] /ItalicAngle 0 "
                       f"/Ascent {_n(f.ascent * sc)} /Descent {_n(f.descent * sc)} /CapHeight {_n(f.cap_height * sc)} "
                       f"/StemV 80 /FontFile2 {ff_n} 0 R >>").encode())
            gids = sorted(f.used)
            w = " ".join(f"{g} [{_n(f.advances[g] * sc)}]" for g in gids)
            cid_n = reserve()
            put(cid_n, (f"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /{base} "
                        f"/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> "
                        f"/FontDescriptor {fd_n} 0 R /DW 0 /W [{w}] /CIDToGIDMap /Identity >>").encode())
            entries = [(g, u) for g, u in sorted(f.used.items()) if u]
            chunks = []
            for i in range(0, len(entries), 100):
                part = entries[i:i + 100]
                lines = "\n".join(f"<{g:04X}> <{chr(u).encode('utf-16-be').hex().upper()}>" for g, u in part)
                chunks.append(f"{len(part)} beginbfchar\n{lines}\nendbfchar")
            cmap = ("/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n"
                    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
                    "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n"
                    "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n"
                    + "\n".join(chunks) + "\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend")
            tu_n = reserve()
            put(tu_n, stream(b"", cmap.encode()))
            put(font_n[k], (f"<< /Type /Font /Subtype /Type0 /BaseFont /{base} /Encoding /Identity-H "
                            f"/DescendantFonts [{cid_n} 0 R] /ToUnicode {tu_n} 0 R >>").encode())

        outline_ref = b""
        if self.outline:
            root = reserve()
            items = [reserve() for _ in self.outline]
            for i, ((title, pi), n) in enumerate(zip(self.outline, items)):
                body = b"<< /Title " + _pdf_str(title) + f" /Parent {root} 0 R /Dest [{page_ns[pi]} 0 R /Fit]".encode()
                if i:
                    body += f" /Prev {items[i - 1]} 0 R".encode()
                if i < len(items) - 1:
                    body += f" /Next {items[i + 1]} 0 R".encode()
                put(n, body + b" >>")
            put(root, f"<< /Type /Outlines /First {items[0]} 0 R /Last {items[-1]} 0 R /Count {len(items)} >>".encode())
            outline_ref = f" /Outlines {root} 0 R /PageMode /UseOutlines".encode()
        put(catalog_n, f"<< /Type /Catalog /Pages {pages_n} 0 R".encode() + outline_ref + b" >>")
        info_n = reserve()
        put(info_n, b"<< /Title " + _pdf_str(self.title) + b" /Producer (Skylog) /Creator (Skylog) >>")

        out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
        offsets = []
        for i, body in enumerate(objs, 1):
            offsets.append(len(out))
            out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
        xref = len(out)
        out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
        out += b"".join(f"{o:010d} 00000 n \n".encode() for o in offsets)
        out += (f"trailer\n<< /Size {len(objs) + 1} /Root {catalog_n} 0 R /Info {info_n} 0 R >>\n"
                f"startxref\n{xref}\n%%EOF\n").encode()
        return bytes(out)
