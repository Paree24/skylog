# Skylog — offline night sky observation logger

Plan and log naked-eye observing sessions. Pick a location, date/time and
light-pollution level, see which constellations and stars are visible on an
interactive sky dome, log what you saw, and save it to a file. It runs entirely
on your machine with no internet and no third-party Python packages.

## Download (Linux)

Grab **`Skylog-linux-x86_64`** from the [latest release](../../releases/latest), then:

```bash
chmod +x Skylog-linux-x86_64
./Skylog-linux-x86_64        # or double-click it in your file manager
```

It's a single self-contained file. You don't need Python or anything else installed.

## Build the double-click app yourself

```bash
python3 build.py     # one-time: builds dist/Skylog (needs internet once, to fetch PyInstaller)
./install.sh         # optional: adds Skylog to the app menu (--desktop also adds a Desktop icon)
```

* **`dist/Skylog`** is one self-contained file (~26 MB) with Python, the catalog and the UI inside. Double-click it, or copy it to any Linux machine; nothing needs to be installed there.
* It opens in your default browser. **Close the tab to quit**, and the app exits by itself about 12 s later. If the browser dies without closing the tab cleanly, the app still exits within about 2.5 minutes. Launching it again while it's running just opens another tab.
* Observations go to **`~/Documents/Skylog/skylog.db`** (SQLite), with exports in `exports/`. Set the `SKYLOG_DATA` environment variable to use another folder.
* Uninstall the launcher with `./install.sh --uninstall`. Your observations are kept.
* Windows/macOS: run `python build.py` on that OS to get `dist/Skylog.exe` / `dist/Skylog.app`. PyInstaller can't cross-compile.

## Run from source

```bash
python3 run.py              # opens http://127.0.0.1:8765 in your browser
python3 run.py --port 9000 --no-browser
```

You only need Python 3.9 or newer, and the standard library is enough. From source, observations are saved in `./observations/` and the server keeps running until you press Ctrl+C.

## Features

| Requirement | How it works |
|---|---|
| **Inputs** | City presets (offline list), manual lat/lon or device location; a night-of date, UTC offset and a 12:00→12:00 time scrubber (▶ animates it); a Bortle 1–9 light-pollution slider |
| **What's visible** | Each star's altitude and azimuth come from the J2000 catalog and local sidereal time. Its magnitude after atmospheric extinction is compared against a limiting magnitude, which depends on Bortle class, twilight (Sun altitude) and moonlight. A constellation counts as *visible* when ≥80 % of its figure is above the horizon and ≥60 % of its pattern stars can be seen; otherwise it is *partial*, *faint* or below the horizon |
| **Planets** | Mercury to Neptune, plus the Moon and its phase. Positions come from JPL's approximate Keplerian elements (valid 1800–2050), within 0.1° of the DE421 ephemeris over 2024–2045. Magnitudes depend on phase and distance |
| **Deep-sky objects** | 132 clusters, nebulae and galaxies: all 110 Messier objects plus the bright non-Messier ones (Hyades, both Magellanic Clouds, Omega Centauri, 47 Tucanae, Carina Nebula, Double Cluster, Coathanger, Jewel Box and others). Each is rated **naked eye**, **binoculars**, **telescope** or **too faint here** for your sky. Fuzzy objects aren't treated like stars: a galaxy's or nebula's light is spread out, so what counts is its *surface brightness* against the sky glow, checked for the whole object and for its brighter core. The eye's contrast threshold for that apparent size comes from Blackwell's measurements, following R. N. Clark's *Visual Astronomy of the Deep Sky*. Light pollution brightens the background, so it hurts fuzzy objects far more than stars. Optics magnify the object but dim the background with it, so they help much less than they do for stars. Clusters also count as seen once their stars are, and nebulae with a star at their centre (M42) once that star is. Checked against about 40 well-known observing limits (`tests/test_visibility.py`) |
| **Visualization** | An all-sky stereographic dome (zenith in the centre, N at top, E on the left) with star colour from B−V, constellation figures and names, star names, an alt/az grid, a compass, and the Sun and Moon with the Moon's phase. Every layer has a toggle and an opacity slider. Scroll to zoom, drag to pan, hover for details, click to log |
| **Logging** | Click an object on the sky or use **+** in the *Visible* list. Each night/site gets its own session with per-item notes, a session note, and seeing and transparency ratings. The log is grouped into planets, deep-sky objects, constellations and stars. **Mark logged objects** shows or hides the gold marks on the map; the log itself is not affected. **Highlight logged only** (or press `h`) dims everything you haven't logged |
| **Storage** | Everything lives in a SQLite database, `skylog.db`. Each observation is its own row, and every change saves immediately as a small update. Nothing ever replaces a whole night, so several open tabs or windows can't overwrite each other. Removing an entry or a night is recoverable: use *Undo*, *Removed entries…* in the Log tab, or *Deleted nights…* in History. Every change is also appended to an `events` table as an audit trail. An older `observations.json` is imported automatically and kept as a backup. **Export** downloads JSON, CSV or Markdown and keeps a copy in `exports/` |
| **Optics** | The *Logging with* bar on the sky view (Eye / Binoculars / Telescope + aperture in mm) sets what new entries were seen with. Each entry's optics can be changed in the Log tab. The same object can be logged once per optic, e.g. by eye and then through binoculars |
| **Log (= the database)** | The Log tab shows **every observation from every night**, straight from `skylog.db`. You can filter by night, optics, type, place, constellation, date range, search text and status (active / removed), and sort by night, time, name, brightness, type, constellation, optics or place. Results are grouped by night, and clicking a night shows it on the sky. Notes and optics can be edited in place, and entries can be removed with Undo or restored later. New observations go into the night you're on; its notes, ratings and observing hours are in the *This night* card. **⤢ Table** opens the same log, with the same filters, as a full-width table with bulk edit, remove and restore, and CSV export of exactly what's filtered |
| **Sky image** | The camera button (or *Export → Sky image*) downloads an HD JPG (2200 px tall; its width follows the shape of what you logged) of the sky at the time on the slider. The image is rendered off-screen, not screenshotted, and zoomed as far as possible (up to 12×) while keeping all your logged objects and their labels in frame. A whole-sky inset shows the zoomed area. Labels avoid each other, star dots, symbols and constellation lines. Your logged objects are highlighted, and a side panel lists what you saw, grouped and timed. A copy goes to `exports/` |
| **Stats** | Stats follow the Log's filters, so they cover one night, a month, one place, only binocular observations, and so on. They include: the share of naked-eye objects that were up during your observing hours that you logged (counted as *distinct* objects across nights); sky coverage, combined across nights, compared with the most your latitudes allow; totals per category, with what you've never logged; a coverage map; and **light pollution by hour, inferred from what you saw**, night by night |
| **Printable sky maps** | **Sky maps PDF** (top bar) makes a print-ready atlas for the current location and any year, or for a single month. Each month opens with a **planning page**: sunset and darkness times; a moonlight calendar showing which nights have no Moon during your times; and what to look for with your eyes, binoculars and a telescope. Each object comes with its brightness, best time, height and direction, and a **light-pollution bar** showing the brightest sky (Bortle 1–9) it can still be seen in, with your sky (default Bortle 5) marked. Then there is **one large all-sky map per chosen time** (default 20:00, 22:00 and 00:00) with the targets marked (○ eyes, □ binoculars, ◇ telescope) and a side list of what's up and where to look. A cover page has a year-at-a-glance table and plain-English instructions. Objects already in your log get a tick. A year is 49 pages: a vector PDF on white pages, made offline by a built-in writer. A copy goes to `exports/` |
| **Checklist** | The 140 brightest objects in the sky: the Moon, the planets, the 100 brightest stars, and deep-sky objects of magnitude ≤ 5. **Ticks fill in automatically from the database**: every observation on any night counts, showing when you first saw it, how many times, and with which optics. Filter by type, *To find*, *Seen* or *Up now*, and log straight from the list |

### How the light-pollution estimate works

Each logged object is re-checked at its logged time against every Bortle class 1–9. The check accounts for its altitude (extinction), its size (diffuse objects are harder to see), twilight and moonlight. A constellation counts as seen when about half of its pattern stars are visible. The highest Bortle class that still lets you see an object is an *upper bound*: your sky was at least that dark. Each hour uses its most demanding object. If everything logged in an hour (Jupiter, Sirius, the Pleiades…) is visible under any sky, that hour tells us nothing, so it keeps your configured value.

**Binoculars and telescopes** reach fainter than the eye, so seeing something through them says much less about the sky. Each observation is judged against the naked-eye limit **plus the optics' extra reach**: 5·log₁₀(aperture ÷ 7 mm) − 0.6 mag, comparing light grasp with a dark-adapted 7 mm pupil, minus losses. That's about +3.7 mag for 50 mm binoculars and +6.7 mag for a 200 mm telescope. For example, Andromeda by eye can prove a fairly dark sky, but through binoculars it's visible from almost anywhere, so it doesn't count as evidence.

Each hour lists every logged object as **catalogue magnitude → effective magnitude** (after haze at its altitude, plus the size penalty for deep-sky objects; for a constellation, this is the faintest of the pattern stars needed). It also shows the brightest sky that object allows. Below that is a **threshold strip** with the limiting magnitude for each of Bortle 1–9 at that moment, with twilight and moonlight included. Classes that would have hidden the hour's most demanding object are crossed out.

Keyboard: `←`/`→` move the time by 15 min, `h` toggles the highlight, and `Esc` closes the popover.

## Layout

```
run.py                  entry point: single-instance check, opens browser, auto-exit
build.py / install.sh   packaging (PyInstaller) and Linux menu/desktop launcher
assets/skylog.png       app icon (tools/make_icon.py)
skylogger/paths.py      bundled-resource and data-folder resolution
skylogger/astro.py      astronomy: sidereal time, alt/az, Sun/Moon, limiting magnitude
skylogger/server.py     JSON API + static files + observation persistence
skylogger/skymaps.py    printable monthly sky maps (targets, moon calendar, page layout)
skylogger/pdf.py        tiny vector PDF writer (embedded, subset TrueType fonts; stdlib only)
data/fonts/             Lato TTF for the PDFs (SIL Open Font License, data/fonts/OFL.txt)
static/                 UI (vanilla HTML/CSS/JS, no CDNs; Lato font bundled in static/fonts, OFL)
data/catalog.json       5,044 stars (mag ≤ 6.5), 89 constellation figures, 132 deep-sky objects
data/raw/               source data — d3-celestial (BSD-3) + constellation figures (CC BY-SA 4.0)
tools/build_catalog.py  regenerates data/catalog.json from data/raw/
tests/                  python3 -m unittest discover tests
```

## Accuracy notes

* Positions are good to about 0.5°, which is plenty for visual planning. Precession from J2000 is ignored.
* City presets use *standard* UTC offsets. During daylight saving time, add 1 to the UTC offset by hand.
* Limiting magnitude is an empirical model (Bortle class → zenith NELM, plus twilight, moonlight and extinction). Treat it as a guide; real conditions vary.
* Bortle limits are *detection* limits: the faintest star you can just make out with effort. When predicting what you'll see (the Visible list, map, atlas), Skylog uses what you'll actually notice, about 0.8 magnitude brighter (`PRACTICAL_MARGIN` in `astro.py`; e.g. ~4.0 overhead at Bortle 7). Low in the sky things also fade faster under light pollution, because the town's glow is brightest towards the horizon (`HORIZON_GLOW`). When inferring light pollution from what you logged, Skylog uses the detection limit, because a sighting proves only that the object was detectable. These rules depend only on the Bortle class and altitude, so they apply at any location.

## License

Copyright (C) 2026 Paree24.

Skylog is free software: you can redistribute it and/or modify it under the terms of the [GNU General Public License](LICENSE) as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the license for details.

Versions up to and including v1.2.2 were released under the BSD 3-Clause License. The bundled data and font keep their own licenses, listed below.

## Credits

* Star, constellation and deep-sky data: [d3-celestial](https://github.com/ofrohn/d3-celestial) by Olaf Frohn, BSD-3-Clause ([`data/raw/LICENSE-d3-celestial.txt`](data/raw/LICENSE-d3-celestial.txt)). It is derived from the Hipparcos catalogue and the Messier and NGC catalogues.
* Constellation figures (the star-to-star lines): CC BY-SA 4.0, credited in [`data/raw/LICENSE-constellation-figures.txt`](data/raw/LICENSE-constellation-figures.txt). The lines in `data/catalog.json` are derived from them and are also CC BY-SA 4.0. Three stars those figures need (including Mira) come from the Hipparcos catalogue (ESA 1997).
* Planet orbital elements: E. M. Standish, *Keplerian Elements for Approximate Positions of the Major Planets* (JPL).
* Font: [Lato](https://www.latofonts.com/) by Łukasz Dziedzic, SIL Open Font License ([`static/fonts/OFL.txt`](static/fonts/OFL.txt)).
