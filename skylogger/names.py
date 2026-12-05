"""Readable star designations: Greek letters spelled out ("γ Ari" -> "Gamma Arietis")."""
import re
from functools import lru_cache

from .astro import catalog

GREEK = {
    "α": "Alpha", "β": "Beta", "γ": "Gamma", "δ": "Delta", "ε": "Epsilon", "ζ": "Zeta", "η": "Eta",
    "θ": "Theta", "ϑ": "Theta", "ι": "Iota", "κ": "Kappa", "λ": "Lambda", "μ": "Mu", "ν": "Nu", "ξ": "Xi",
    "ο": "Omicron", "π": "Pi", "ρ": "Rho", "σ": "Sigma", "ς": "Sigma", "τ": "Tau", "υ": "Upsilon",
    "φ": "Phi", "ϕ": "Phi", "χ": "Chi", "ψ": "Psi", "ω": "Omega",
}
_SUPERSCRIPT = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹", "0123456789")
# a Greek letter, an optional index (θ1, ο²), and optionally a constellation abbreviation after it
_RE = re.compile(r"([αβγδεζηθϑικλμνξοπρσςτυφϕχψω])([0-9⁰¹²³⁴⁵⁶⁷⁸⁹]*)(?:\s+([A-Z][A-Za-z]{2})\b)?")


@lru_cache(maxsize=1)
def _genitives():
    return {c["id"]: c["gen"] for c in catalog()["constellations"] if c.get("gen")}


def greek_words(text):
    """'δ And' -> 'Delta Andromedae', 'θ1 Tau' -> 'Theta1 Tauri', 'χ Persei' -> 'Chi Persei'."""
    if not text or not _RE.search(text):
        return text

    def word(m):
        out = GREEK[m.group(1)] + m.group(2).translate(_SUPERSCRIPT)
        con = m.group(3)
        if con:
            out += " " + _genitives().get(con, con)
        return out

    return _RE.sub(word, text)
