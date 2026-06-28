"""
Winning-formula codification + the per-ad prompt-builder model.

- codify(): contrast Winners vs Losers across the categorical creative-schema
  fields -> the winning formula (value + how strongly winners favor it over losers).
- preset(): the editable preset rows (one per "part") shown above the builder.
- build_card(): for one ad in a category, the part controls (Locked / Recommended /
  Freeform) per the performance diagnosis. The prompt itself is assembled client-side
  from these parts so it updates live as chips change.
"""
from __future__ import annotations

import json
from collections import Counter

import engine
from views import DATA_DIR, _client_safe

FORMULA_DIR = DATA_DIR / "formula"

# part: (key, group, label, primary categorical field or None)
# (no "format" part — unreliable for images, and some were uploaded as screenshots)
PARTS = [
    ("hook", "attention", "Hook / concept", "creative_archetype"),
    ("visual", "attention", "Visual & people", "human_presence"),
    ("headline", "attention", "Headline / messaging", "message_type"),
    ("aesthetic", "attention", "Aesthetic style", "aesthetic_style"),
    ("claim", "conversion", "Core claim / benefit", "benefit_type"),
    ("proof", "conversion", "Proof / trust", "proof_type"),
    ("offer", "conversion", "Offer mechanic", "offer_mechanic"),
    ("cta", "conversion", "Call to action", None),
    ("color", "look", "Color palette", "color_temperature"),
    ("text_placement", "look", "Text & placement", "text_density"),
    ("tagline", "look", "Tagline", None),
    ("graphics", "look", "Graphics / props", None),
]

# Freeform option sets for the Look knobs (the shallow variations).
LOOK_OPTIONS = {
    "color": ["brand palette", "high-contrast dark", "bright & warm", "cool & clean", "bold duotone", "muted pastel"],
    "text_placement": ["headline top", "headline bottom", "centered overlay", "minimal text", "left-aligned block"],
    "tagline": ["benefit tagline", "question hook", "price / offer line", "social-proof line", "no tagline"],
    "graphics": ["product hero", "before / after", "badge / seal", "icon callouts", "lifestyle scene", "data / stat callout"],
}

# Each non-loser category reduces to (CTR ok?, CPA ok?). Impressions = reach/budget.
CATEGORY_DIAGNOSIS = {
    "winners": {"ctr_ok": True, "cpa_ok": True, "mode": "Keep & vary"},
    "strong_potential": {"ctr_ok": True, "cpa_ok": True, "mode": "Scale & vary"},
    "lightweight": {"ctr_ok": False, "cpa_ok": True, "mode": "Fix attention"},
    "medium_potential": {"ctr_ok": False, "cpa_ok": True, "mode": "Fix attention"},
    "heavyweight": {"ctr_ok": True, "cpa_ok": False, "mode": "Fix conversion"},
    "weak_potential": {"ctr_ok": True, "cpa_ok": False, "mode": "Fix conversion"},
    # losers: no prompts
}


def control_for(group: str, diag: dict) -> str:
    """Locked / Recommended / Freeform for a part group, given the diagnosis."""
    if group == "look":
        return "freeform"
    if group == "format":
        return "recommended"
    if group == "attention":
        if diag["ctr_ok"] and diag["cpa_ok"]:
            return "locked"          # winners / strong potential: keep the formula
        return "locked" if not diag["ctr_ok"] else "recommended"  # fix attention vs. it's fine
    if group == "conversion":
        if diag["ctr_ok"] and diag["cpa_ok"]:
            return "locked"
        return "locked" if not diag["cpa_ok"] else "recommended"  # fix conversion vs. it's fine
    return "recommended"


# --------------------------------------------------------------------------- #
# Contrast codification
# --------------------------------------------------------------------------- #
def _counts(labels_list: list[dict], field: str) -> Counter:
    c = Counter()
    for lab in labels_list:
        v = (lab.get(field) or "").strip().lower()
        if v and v != "unclear":
            c[v] += 1
    return c


def codify(winners: list[dict], losers: list[dict]) -> dict:
    """field -> {value, winners_pct, losers_pct, edge}. The 'edge' is how much more
    the winners favor that value than the losers do (the contrast signal)."""
    formula = {}
    nw, nl = max(len(winners), 1), max(len(losers), 1)
    for field, opts in engine.FIELD_OPTIONS.items():
        wc = _counts(winners, field)
        if not wc:
            continue
        value, wn = wc.most_common(1)[0]
        w_pct = round(wn / nw * 100)
        l_pct = round(_counts(losers, field).get(value, 0) / nl * 100) if losers else 0
        formula[field] = {"value": value, "winners_pct": w_pct, "losers_pct": l_pct, "edge": w_pct - l_pct}
    return formula


def preset(formula: dict) -> list[dict]:
    """Editable preset rows — one per part (skips parts with no categorical field)."""
    rows = []
    for key, group, label, primary in PARTS:
        if not primary or primary not in formula:
            continue
        f = formula[primary]
        rows.append({
            "key": key, "group": group, "label": label, "field": primary,
            "value": f["value"], "options": engine.FIELD_OPTIONS.get(primary, []),
            "winners_pct": f["winners_pct"], "losers_pct": f["losers_pct"], "edge": f["edge"],
        })
    return rows


def build_card(category: str, labels: dict, formula: dict) -> dict | None:
    diag = CATEGORY_DIAGNOSIS.get(category)
    if diag is None:
        return None  # losers / unknown -> no prompts
    parts = []
    for key, group, label, primary in PARTS:
        control = control_for(group, diag)
        ad_val = (labels.get(primary) or "").strip().lower() if primary else None
        fval = formula.get(primary, {}).get("value") if primary else None
        if group == "look" or not primary:
            options = LOOK_OPTIONS.get(key, [])
            value = options[0] if options else (ad_val or "")
            control = "freeform"
        elif control == "locked":
            value = fval or ad_val or ""
            options = [value]
        else:  # recommended
            value = fval or ad_val or ""
            options = engine.FIELD_OPTIONS.get(primary, [])
        parts.append({
            "key": key, "label": label, "group": group, "control": control, "field": primary,
            "value": value, "options": options, "ad_value": ad_val,
        })
    return {"category": category, "mode": diag["mode"], "ctr_ok": diag["ctr_ok"], "cpa_ok": diag["cpa_ok"], "parts": parts}


# --------------------------------------------------------------------------- #
# Persistence (the per-client "what works" memory)
# --------------------------------------------------------------------------- #
def save(client: str, ad_type: str, formula: dict, counts: dict) -> None:
    d = FORMULA_DIR
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{_client_safe(client)}.json").write_text(
        json.dumps({"client": _client_safe(client), "ad_type": ad_type, "formula": formula, "counts": counts}, indent=2),
        encoding="utf-8",
    )


def load(client: str) -> dict | None:
    p = FORMULA_DIR / f"{_client_safe(client)}.json"
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return None
    return None
