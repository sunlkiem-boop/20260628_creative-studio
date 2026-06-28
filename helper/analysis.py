"""
Tab 1 — Performance Review core logic.

Pure analytics, no LLM. Takes a Meta Ads Manager CSV export (one row per
ad x age-segment, every metric column suffixed with one of two reporting
periods) and:

  1. detects the two reporting periods (and refuses if there aren't two),
  2. aggregates each ad up from its age-segment rows using the underlying
     COUNTS (impressions, clicks, spend, results) — never by averaging ratios,
  3. applies the delivery / impressions / CTR / CPA filter gates (each
     impressions/CTR/CPA gate must hold in BOTH periods),
  4. splits each metric high/low at a percentile cutoff and maps the
     (impressions, CTR, CPA) triple to one of seven categories,
  5. ranks within each category and writes two plain-English one-liners per ad
     (a relative read vs. category peers + trend, and a cross-segment insight).

Metric conventions, verified against the Vocara export:
  CTR (all) = Clicks (all) / Impressions * 100
  CPA       = Amount spent (USD) / Results
"""
from __future__ import annotations

import csv
import io
import math
import re
from datetime import datetime
from typing import Optional

# --------------------------------------------------------------------------- #
# Column / category constants
# --------------------------------------------------------------------------- #
# Base column names (without the " (period)" suffix) for the three headline
# metrics we classify on, and the four count columns we aggregate from.
CORE_METRICS = {
    "impressions": "Impressions",
    "ctr": "CTR (all)",
    "cpa": "Cost per result",
}
COUNT_COLS = {
    "impressions": "Impressions",
    "clicks": "Clicks (all)",
    "spend": "Amount spent (USD)",
    "results": "Results",
}

COL_AD_NAME = "Ad name"
COL_AGE = "Age"
# Meta names the delivery column differently across export formats.
COL_DELIVERY_CANDIDATES = ["Delivery status", "Ad delivery", "Delivery"]

AGE_ORDER = ["18-24", "25-34", "35-44", "45-54", "55-64", "65+"]

# A reporting period in a header looks like "(Jun 22, 2026 - Jun 24, 2026)".
_DATE_RANGE_RE = re.compile(
    r"\(([A-Z][a-z]{2} \d{1,2}, \d{4})\s*-\s*([A-Z][a-z]{2} \d{1,2}, \d{4})\)"
)

# (impressions_high, ctr_high, cpa_high) -> category key.
# cpa_high == True means EXPENSIVE results (bad). All 8 combos covered; the two
# low-CTR/high-CPA combos both fall to "losers".
TRIPLE_TO_CATEGORY = {
    (True, True, False): "winners",
    (True, True, True): "heavyweight",
    (True, False, False): "lightweight",
    (False, True, False): "strong_potential",
    (False, False, False): "medium_potential",
    (False, True, True): "weak_potential",
    (True, False, True): "losers",
    (False, False, True): "losers",
}

# Display order + human copy for each category.
CATEGORY_META = [
    ("winners", "Winners", "Lots of people saw it, they clicked often, and each result was cheap."),
    ("heavyweight", "Heavyweight", "Big reach and strong clicks, but each result is expensive."),
    ("lightweight", "Lightweight", "Big reach and cheap results, but people rarely click."),
    ("strong_potential", "Strong potential", "Smaller reach, yet strong clicks and cheap results — worth scaling."),
    ("medium_potential", "Medium potential", "Smaller reach and softer clicks, but results are still cheap."),
    ("weak_potential", "Weak potential", "Smaller reach with strong clicks, but results come expensive."),
    ("losers", "Losers", "People rarely click and each result is expensive."),
]
CATEGORY_LABELS = {k: lbl for k, lbl, _ in CATEGORY_META}
CATEGORY_DESCRIPTIONS = {k: desc for k, _, desc in CATEGORY_META}


# --------------------------------------------------------------------------- #
# Small numeric helpers
# --------------------------------------------------------------------------- #
def _num(raw: Optional[str]) -> Optional[float]:
    """Parse a Meta cell to a float. Blank/'--'/'N/A' -> None (missing, not 0)."""
    if raw is None:
        return None
    s = str(raw).strip().replace(",", "").replace("$", "").replace("%", "").strip()
    if s == "" or s.lower() in {"--", "-", "n/a", "na", "none"}:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _percentile(values: list[float], p: float) -> Optional[float]:
    """Linear-interpolation percentile (numpy default method). p in [0,100]."""
    vals = sorted(v for v in values if v is not None)
    if not vals:
        return None
    if len(vals) == 1:
        return vals[0]
    k = (p / 100.0) * (len(vals) - 1)
    lo = math.floor(k)
    hi = math.ceil(k)
    if lo == hi:
        return vals[int(k)]
    return vals[lo] + (vals[hi] - vals[lo]) * (k - lo)


def _rank_high(value: Optional[float], values: list[float]) -> int:
    """1 = highest. Missing sorts last."""
    if value is None:
        return len(values) + 1
    return 1 + sum(1 for v in values if v is not None and v > value)


def _rank_low(value: Optional[float], values: list[float]) -> int:
    """1 = lowest (best for cost). Missing sorts last."""
    if value is None:
        return len(values) + 1
    return 1 + sum(1 for v in values if v is not None and v < value)


def _mean(values: list[float]) -> Optional[float]:
    vals = [v for v in values if v is not None]
    return sum(vals) / len(vals) if vals else None


# --------------------------------------------------------------------------- #
# Parsing
# --------------------------------------------------------------------------- #
class Dataset:
    """Parsed CSV: rows grouped by ad, resolved column map, the two periods."""

    def __init__(self, ads, periods, age_segments, delivery_statuses, warnings):
        self.ads = ads  # {ad_name: {"delivery": str, "rows": [rowdict, ...]}}
        self.periods = periods  # [{label,start,end}, ...] index 0 = recent (P1)
        self.age_segments = age_segments  # present, in AGE_ORDER
        self.delivery_statuses = delivery_statuses  # present
        self.warnings = warnings
        self.age_available = len(age_segments) > 1


class TwoPeriodError(ValueError):
    """Raised when the CSV does not contain two reporting periods."""


def _find_periods(headers: list[str]) -> list[dict]:
    """Distinct (start,end) date ranges across the three core-metric columns."""
    seen: dict[tuple, dict] = {}
    core_names = set(CORE_METRICS.values())
    for h in headers:
        m = _DATE_RANGE_RE.search(h)
        if not m:
            continue
        base = h[: m.start()].strip()
        if base not in core_names:
            continue
        start_s, end_s = m.group(1), m.group(2)
        key = (start_s, end_s)
        if key not in seen:
            try:
                start = datetime.strptime(start_s, "%b %d, %Y").date()
                end = datetime.strptime(end_s, "%b %d, %Y").date()
            except ValueError:
                continue
            seen[key] = {
                "label": f"{start_s} – {end_s}",
                "start": start.isoformat(),
                "end": end.isoformat(),
                "_end": end,
                "_start": start,
                "start_s": start_s,
                "end_s": end_s,
                # exact range text as it appears in the header (dash spacing varies
                # between Meta exports — "2026 - Jun" vs "2026-Jun"), so reuse it verbatim.
                "raw": m.group(0)[1:-1],
            }
    # newest end first
    periods = sorted(seen.values(), key=lambda d: (d["_end"], d["_start"]), reverse=True)
    return periods


def _col(base: str, period: dict) -> str:
    return f"{base} ({period['raw']})"


def parse_csv(data: bytes | str) -> Dataset:
    text = data.decode("utf-8-sig") if isinstance(data, (bytes, bytearray)) else data
    reader = csv.DictReader(io.StringIO(text))
    headers = reader.fieldnames or []
    warnings: list[str] = []

    periods = _find_periods(headers)
    if len(periods) < 2:
        raise TwoPeriodError(
            "This CSV only has one reporting period. The analyzer compares two "
            "periods (a recent window vs. a prior window), so re-export from Meta "
            "Ads Manager with Compare mode on (two date ranges) and upload again."
        )
    if len(periods) > 2:
        warnings.append(
            f"Found {len(periods)} reporting periods; using the two most recent."
        )
    periods = periods[:2]  # index 0 = recent = Period 1

    if COL_AD_NAME not in headers:
        raise ValueError(f"CSV is missing the required '{COL_AD_NAME}' column.")
    has_age = COL_AGE in headers
    delivery_col = next((c for c in COL_DELIVERY_CANDIDATES if c in headers), None)
    has_delivery = delivery_col is not None
    if not has_delivery:
        warnings.append("No 'Delivery status' column in this export, so every ad is treated as active and "
                        "you can't filter by delivery. Re-export with Delivery status to exclude paused/inactive ads.")

    # Warn (don't fail) if a count column is missing for either period — we fall
    # back to impression-weighted ratios when aggregating.
    for key, base in COUNT_COLS.items():
        for per in periods:
            if _col(base, per) not in headers:
                warnings.append(f"Missing column '{_col(base, per)}'; aggregation will approximate {key}.")

    # CTR needs a "CTR (all)" or a "Clicks (all)" column. If both are absent we can't
    # measure click rate at all — say so loudly, else the high-CTR categories silently empty.
    ctr_available = any(
        _col(CORE_METRICS["ctr"], per) in headers or _col(COUNT_COLS["clicks"], per) in headers
        for per in periods
    )
    if not ctr_available:
        warnings.insert(0, "This export has no 'CTR (all)' or 'Clicks (all)' column, so click-through "
                        "rate can't be measured — the categories that need a high click rate (Winners, "
                        "Heavyweight, Strong & Weak potential) will stay empty. Re-export from Meta Ads "
                        "Manager with CTR (all) or Clicks (all) included.")

    ads: dict[str, dict] = {}
    age_present: set[str] = set()
    delivery_present: set[str] = set()

    for row in reader:
        name = (row.get(COL_AD_NAME) or "").strip()
        if not name:
            continue
        age = (row.get(COL_AGE) or "").strip() if has_age else ""
        if age:
            age_present.add(age)
        # No delivery column → treat every ad as active so it isn't silently filtered out.
        delivery = (row.get(delivery_col) or "").strip().lower() if has_delivery else "active"
        if delivery:
            delivery_present.add(delivery)
        entry = ads.setdefault(name, {"delivery_counts": {}, "rows": []})
        entry["rows"].append(row)
        entry["delivery_counts"][delivery] = entry["delivery_counts"].get(delivery, 0) + 1

    # Resolve each ad's delivery status to its most common row value.
    for entry in ads.values():
        entry["delivery"] = max(entry["delivery_counts"], key=entry["delivery_counts"].get)

    age_segments = [a for a in AGE_ORDER if a in age_present]
    # keep any non-standard age labels too, appended after the known order
    age_segments += sorted(a for a in age_present if a not in AGE_ORDER)
    delivery_statuses = sorted(delivery_present)

    # Which core metrics can actually be computed in the recent period (Period 1) —
    # used to flag a broken export at UPLOAD, before the user runs the analysis.
    p1 = periods[0]
    missing = []
    if _col(COUNT_COLS["impressions"], p1) not in headers:
        missing.append("Impressions")
    if not (_col(CORE_METRICS["ctr"], p1) in headers or _col(COUNT_COLS["clicks"], p1) in headers):
        missing.append("CTR (all) or Clicks (all)")
    if not (_col(CORE_METRICS["cpa"], p1) in headers
            or (_col(COUNT_COLS["spend"], p1) in headers and _col(COUNT_COLS["results"], p1) in headers)):
        missing.append("Cost per result (or Amount spent + Results)")

    ds = Dataset(ads, periods, age_segments, delivery_statuses, warnings)
    ds.missing_metrics = missing
    return ds


# --------------------------------------------------------------------------- #
# Aggregation
# --------------------------------------------------------------------------- #
def _aggregate(rows: list[dict], period: dict) -> dict:
    """Roll a set of age-segment rows into one {imp,ctr,cpa,...} for a period."""
    imp = _sum_col(rows, COUNT_COLS["impressions"], period)
    clicks = _sum_col(rows, COUNT_COLS["clicks"], period)
    spend = _sum_col(rows, COUNT_COLS["spend"], period)
    results = _sum_col(rows, COUNT_COLS["results"], period)

    if imp and imp > 0 and clicks is not None:
        ctr = clicks / imp * 100.0
    else:
        ctr = _weighted_ratio(rows, CORE_METRICS["ctr"], period)  # fallback
    if results and results > 0 and spend is not None:
        cpa = spend / results
    else:
        cpa = _weighted_ratio(rows, CORE_METRICS["cpa"], period, weight_col=COUNT_COLS["impressions"])

    return {
        "imp": imp,
        "ctr": ctr,
        "cpa": cpa,
        "clicks": clicks,
        "spend": spend,
        "results": results,
    }


def _sum_col(rows: list[dict], base: str, period: dict) -> Optional[float]:
    col = _col(base, period)
    vals = [_num(r.get(col)) for r in rows]
    present = [v for v in vals if v is not None]
    return sum(present) if present else None


def _weighted_ratio(rows, base, period, weight_col=None) -> Optional[float]:
    """Fallback when count columns are absent: impression-weighted mean of a
    ratio column (or simple mean if no weights)."""
    col = _col(base, period)
    pairs = []
    for r in rows:
        v = _num(r.get(col))
        if v is None:
            continue
        w = 1.0
        if weight_col:
            w = _num(r.get(_col(weight_col, period))) or 0.0
        pairs.append((v, w))
    if not pairs:
        return None
    if weight_col and sum(w for _, w in pairs) > 0:
        return sum(v * w for v, w in pairs) / sum(w for _, w in pairs)
    return sum(v for v, _ in pairs) / len(pairs)


def _ad_view(entry: dict, periods: list[dict], selected_ages: Optional[set]) -> dict:
    """Build an ad's aggregated view for the current age selection, plus a
    per-segment Period-1 breakdown for the segment-insight one-liner."""
    rows = entry["rows"]
    if selected_ages is not None:
        rows = [r for r in rows if (r.get(COL_AGE) or "").strip() in selected_ages]
    p1 = _aggregate(rows, periods[0])
    p2 = _aggregate(rows, periods[1])

    segments: dict[str, dict] = {}
    for r in entry["rows"]:
        age = (r.get(COL_AGE) or "").strip()
        if not age:
            continue
        segments[age] = _aggregate([r], periods[0])

    return {"p1": p1, "p2": p2, "segments": segments, "n_rows": len(rows)}


# --------------------------------------------------------------------------- #
# Inspect (prefills for the upload screen)
# --------------------------------------------------------------------------- #
def inspect(ds: Dataset) -> dict:
    """Numbers/options to pre-fill the filter screen after a quick look."""
    missing = getattr(ds, "missing_metrics", [])
    if missing:
        return {
            "ok": False,
            "reason": "missing_columns",
            "error": "This CSV can't be analyzed — it's missing: " + ", ".join(missing)
                     + ". Re-export from Meta Ads Manager with those columns included (especially CTR, "
                     "which drives the Winners/Heavyweight/potential categories), then upload again.",
            "missing": missing,
        }
    imp_pool, ctr_pool, cpa_pool = [], [], []
    for entry in ds.ads.values():
        for per in ds.periods:
            agg = _aggregate(entry["rows"], per)
            if agg["imp"] is not None:
                imp_pool.append(agg["imp"])
            if agg["ctr"] is not None:
                ctr_pool.append(agg["ctr"])
            if agg["cpa"] is not None:
                cpa_pool.append(agg["cpa"])
    return {
        "ok": True,
        "n_ads": len(ds.ads),
        "ad_names": list(ds.ads.keys()),
        "periods": [
            {"label": p["label"], "start": p["start"], "end": p["end"], "which": "period1" if i == 0 else "period2"}
            for i, p in enumerate(ds.periods)
        ],
        "age_segments": ds.age_segments,
        "age_available": ds.age_available,
        "delivery_statuses": ds.delivery_statuses,
        "prefills": {
            "impressions": round(_mean(imp_pool)) if imp_pool else 0,
            "ctr": round(_mean(ctr_pool), 4) if ctr_pool else 0,
            "cpa": round(_mean(cpa_pool), 2) if cpa_pool else 0,
        },
        "warnings": ds.warnings,
    }


# --------------------------------------------------------------------------- #
# Analyze (filter -> classify -> rank -> one-liners)
# --------------------------------------------------------------------------- #
def analyze(ds: Dataset, filters: dict, display: dict, age_selection,
            media_types: dict = None, media_filter: str = "all") -> dict:
    media_types = media_types or {}
    # ---- resolve age selection -------------------------------------------- #
    all_ages = set(ds.age_segments)
    if not ds.age_available or not age_selection or "all" in age_selection:
        selected = None  # all ages
        selected_label = ds.age_segments
    else:
        selected = {a for a in age_selection if a in all_ages} or None
        selected_label = sorted(selected, key=lambda a: AGE_ORDER.index(a) if a in AGE_ORDER else 99) if selected else ds.age_segments

    # ---- build aggregated ad views ---------------------------------------- #
    ads = []
    for name, entry in ds.ads.items():
        view = _ad_view(entry, ds.periods, selected)
        if view["n_rows"] == 0:
            continue  # no data for the selected segments
        ads.append({"name": name, "delivery": entry["delivery"], "media_type": media_types.get(name), **view})

    # media-type counts (before filtering) for the Image / Video toggle
    media_counts = {"image": 0, "video": 0, "untyped": 0}
    for a in ads:
        media_counts["image" if a["media_type"] == "image" else "video" if a["media_type"] == "video" else "untyped"] += 1

    # apply the Image / Video filter (untyped ads only appear under "All", since
    # video and image perform and are briefed differently — analyze each on its own)
    if media_filter in ("image", "video"):
        ads = [a for a in ads if a["media_type"] == media_filter]

    n_input = len(ads)

    # ---- filter gates ----------------------------------------------------- #
    delivery_sel = {d.lower() for d in (filters.get("delivery") or [])}
    t_imp = float(filters.get("impressions_min") or 0)
    t_ctr = float(filters.get("ctr_min") or 0)
    t_cpa = float(filters.get("cpa_max") or 0)

    kept, n_excl_delivery, n_excl_filters = [], 0, 0
    for ad in ads:
        if delivery_sel and ad["delivery"] not in delivery_sel:
            n_excl_delivery += 1
            continue
        if not _passes_gates(ad, t_imp, t_ctr, t_cpa):
            n_excl_filters += 1
            continue
        kept.append(ad)

    # ---- classification distributions (Period 1) -------------------------- #
    pct = float(display.get("percentile") or 50)
    imps = [a["p1"]["imp"] for a in kept]
    ctrs = [a["p1"]["ctr"] for a in kept]
    cpas = [a["p1"]["cpa"] for a in kept]
    cut_imp = _percentile(imps, pct)
    cut_ctr = _percentile(ctrs, pct)
    cut_cpa = _percentile(cpas, pct)

    # "High" means strictly ABOVE the percentile cutoff (a bar to exceed). This
    # matters when a metric has a mass of ties at the cutoff — e.g. many low-
    # volume ads with 0 clicks make the median CTR 0; `>` correctly sorts those
    # zero-click ads to "low CTR" instead of lumping them in as "high".
    buckets: dict[str, list] = {k: [] for k, _, _ in CATEGORY_META}
    for ad in kept:
        imp_high = ad["p1"]["imp"] is not None and cut_imp is not None and ad["p1"]["imp"] > cut_imp
        ctr_high = ad["p1"]["ctr"] is not None and cut_ctr is not None and ad["p1"]["ctr"] > cut_ctr
        # missing CPA (spend but no results, or no data) counts as expensive/bad.
        if ad["p1"]["cpa"] is None or cut_cpa is None:
            cpa_high = True
        else:
            cpa_high = ad["p1"]["cpa"] > cut_cpa
        cat = TRIPLE_TO_CATEGORY[(imp_high, ctr_high, cpa_high)]
        ad["_signature"] = {"imp_high": imp_high, "ctr_high": ctr_high, "cpa_high": cpa_high}
        buckets[cat].append(ad)

    # ---- account-wide benchmark (active ads, >=1 impression, all ages) ---- #
    benchmark = _account_benchmark(ds, media_types, media_filter)

    # ---- rank within category, cap, build one-liners ---------------------- #
    per_cat = int(display.get("per_category") or 10)
    categories = []
    for key, label, desc in CATEGORY_META:
        members = buckets[key]
        ranked = _rank_members(members, key, imps, ctrs, cpas)
        capped = ranked[:per_cat]
        rows = []
        for ad in capped:
            rows.append(
                {
                    "ad_name": ad["name"],
                    "delivery": ad["delivery"],
                    "media_type": ad.get("media_type"),
                    "p1": _round_metrics(ad["p1"]),
                    "p2": _round_metrics(ad["p2"]),
                    "delta": _deltas(ad["p1"], ad["p2"]),
                    "below_avg": _below_avg(ad, benchmark),
                    "read": _build_read(ad, members, key),
                    "trend": _build_trend(ad),
                    "segment_insight": _build_segment_insight(ad, selected, ds.age_available),
                }
            )
        note = None
        if len(members) == 0:
            note = "No ads landed in this category."
        elif len(members) < per_cat:
            note = f"Only {len(members)} ad{'s' if len(members) != 1 else ''} qualify (fewer than the {per_cat} requested)."
        categories.append(
            {
                "key": key,
                "label": label,
                "description": desc,
                "count": len(members),
                "shown": len(capped),
                "avg": _cat_avg(members),
                "note": note,
                "ads": rows,
            }
        )

    return {
        "ok": True,
        "periods": [
            {"label": p["label"], "start": p["start"], "end": p["end"], "which": "period1" if i == 0 else "period2"}
            for i, p in enumerate(ds.periods)
        ],
        "age_available": ds.age_available,
        "age_selection": selected_label,
        "benchmark": benchmark,
        "summary": _account_summary(ds, media_types),
        "media_counts": media_counts,
        "media_filter": media_filter,
        "categories": categories,
        "counts": {
            "input": n_input,
            "kept": len(kept),
            "excluded_delivery": n_excl_delivery,
            "excluded_filters": n_excl_filters,
        },
        "cutoffs": {
            "percentile": pct,
            "impressions": _r(cut_imp),
            "ctr": _r(cut_ctr, 4),
            "cpa": _r(cut_cpa, 2),
        },
        "warnings": ds.warnings,
    }


def _passes_gates(ad: dict, t_imp: float, t_ctr: float, t_cpa: float) -> bool:
    """Active gates apply only where data EXISTS. Missing values never exclude an
    ad (so every ad gets analyzed even with gaps); a gate fails only when a period
    HAS a value that misses the bar. For periods with data, both must satisfy
    (0 threshold = ignore)."""
    for per in ("p1", "p2"):
        m = ad[per]
        if t_imp > 0 and m["imp"] is not None and m["imp"] < t_imp:
            return False
        if t_ctr > 0 and m["ctr"] is not None and m["ctr"] < t_ctr:
            return False
        if t_cpa > 0 and m["cpa"] is not None and m["cpa"] > t_cpa:
            return False
    return True


def _deltas(p1: dict, p2: dict) -> dict:
    """Period-over-period change (recent vs. prior): % for impressions & cost per
    result, percentage-POINTS for CTR (it's already a percentage)."""
    def pct(a, b):
        if a is None or b is None or b == 0:
            return None
        return (a - b) / b * 100.0
    ctr_pp = (p1["ctr"] - p2["ctr"]) if (p1["ctr"] is not None and p2["ctr"] is not None) else None
    return {
        "imp_pct": _r(pct(p1["imp"], p2["imp"]), 1),
        "cpa_pct": _r(pct(p1["cpa"], p2["cpa"]), 1),
        "ctr_pp": _r(ctr_pp, 2),
    }


def _rank_members(members, key, imps, ctrs, cpas) -> list:
    """Sort by a good-direction composite, with DETERMINISTIC tiebreakers
    (impressions desc, then cost/result asc, then name) so equal-composite ads —
    e.g. a segment where every CTR is 0 — never reshuffle between runs. Losers
    are worst-first."""

    def composite(ad):
        pr_imp = _pct_rank(ad["p1"]["imp"], imps)  # higher better
        pr_ctr = _pct_rank(ad["p1"]["ctr"], ctrs)  # higher better
        pr_cpa = 1.0 - _pct_rank(ad["p1"]["cpa"], cpas)  # lower cpa better
        return (pr_imp + pr_ctr + pr_cpa) / 3.0

    # Stable multi-pass: apply tiebreakers first (lowest priority), composite last.
    out = sorted(members, key=lambda a: a["name"])
    out.sort(key=lambda a: a["p1"]["cpa"] if a["p1"]["cpa"] is not None else float("inf"))
    out.sort(key=lambda a: a["p1"]["imp"] or 0, reverse=True)
    out.sort(key=composite, reverse=(key != "losers"))
    return out


def _account_summary(ds: "Dataset", media_types: dict = None) -> dict:
    """Account-wide rollup for the top-of-results summary: overall CTR & cost per
    result (both periods + week-on-week change), image vs video, and per-age. All
    aggregated from underlying COUNTS (Σclicks/Σimp, Σspend/Σresults)."""
    media_types = media_types or {}
    periods = ds.periods
    all_rows: list = []
    by_type_rows = {"image": [], "video": []}
    for name, entry in ds.ads.items():
        all_rows.extend(entry["rows"])
        mt = media_types.get(name)
        if mt in by_type_rows:
            by_type_rows[mt].extend(entry["rows"])

    def pack(rows, p):
        a = _aggregate(rows, p)
        return {"ctr": _r(a["ctr"], 2), "cpa": _r(a["cpa"], 2),
                "imp": int(a["imp"]) if a["imp"] else 0,
                "results": int(a["results"]) if a["results"] else 0,
                "spend": _r(a["spend"], 0) if a["spend"] else 0}

    def pct(cur, prev):
        return _r((cur - prev) / prev * 100.0, 1) if (cur is not None and prev) else None

    p1, p2 = pack(all_rows, periods[0]), pack(all_rows, periods[1])
    wow = {
        "ctr_pp": _r(p1["ctr"] - p2["ctr"], 2) if (p1["ctr"] is not None and p2["ctr"] is not None) else None,
        "cpa_pct": pct(p1["cpa"], p2["cpa"]),
        "imp_pct": pct(p1["imp"], p2["imp"]),
    }
    by_type = {t: pack(r, periods[0]) for t, r in by_type_rows.items() if r}
    by_age = {}
    if ds.age_available:
        for age in ds.age_segments:
            ar = [r for r in all_rows if (r.get(COL_AGE) or "").strip() == age]
            if ar:
                by_age[age] = pack(ar, periods[0])
    return {"p1": p1, "p2": p2, "wow": wow, "by_type": by_type, "by_age": by_age}


def _account_benchmark(ds: "Dataset", media_types: dict = None, media_filter: str = "all") -> dict:
    """Average CTR & CPA over ACTIVE ads with >=1 impression (all ages, Period 1).
    With an Image/Video filter on, it's computed WITHIN that media type, so
    'below account average' compares like with like (video and image differ)."""
    media_types = media_types or {}
    ctrs, cpas = [], []
    for name, entry in ds.ads.items():
        if entry["delivery"] != "active":
            continue
        if media_filter in ("image", "video") and media_types.get(name) != media_filter:
            continue
        agg = _aggregate(entry["rows"], ds.periods[0])
        if agg["imp"] and agg["imp"] >= 1:
            if agg["ctr"] is not None:
                ctrs.append(agg["ctr"])
            if agg["cpa"] is not None:
                cpas.append(agg["cpa"])
    return {"ctr": _r(_mean(ctrs), 2), "cpa": _r(_mean(cpas), 2), "n": len(ctrs)}


def _below_avg(ad: dict, bench: dict) -> bool:
    """True when the ad underperforms the account average on BOTH dimensions:
    click rate below average AND cost per result above average. Only judged for
    ads with >=1 impression in the current view."""
    if bench["ctr"] is None or bench["cpa"] is None:
        return False
    p1 = ad["p1"]
    if not p1["imp"] or p1["imp"] < 1:
        return False
    ctr_bad = p1["ctr"] is None or p1["ctr"] < bench["ctr"]
    cpa_bad = p1["cpa"] is None or p1["cpa"] > bench["cpa"]
    return ctr_bad and cpa_bad


def _cat_avg(members: list) -> dict:
    """Average CTR & CPA of a category's ACTIVE, >=1-impression ads — overall and
    split by media type, so image vs video read apples-to-apples."""
    def avg(pool):
        ctrs = [m["p1"]["ctr"] for m in pool if m["p1"]["ctr"] is not None]
        cpas = [m["p1"]["cpa"] for m in pool if m["p1"]["cpa"] is not None]
        return {"ctr": _r(_mean(ctrs), 2), "cpa": _r(_mean(cpas), 2), "n": len(pool)}
    elig = [m for m in members if m["delivery"] == "active" and m["p1"]["imp"] and m["p1"]["imp"] >= 1]
    return {
        **avg(elig),
        "image": avg([m for m in elig if m.get("media_type") == "image"]),
        "video": avg([m for m in elig if m.get("media_type") == "video"]),
    }


def _pct_rank(value: Optional[float], values: list[float]) -> float:
    """Fraction of non-missing values <= value, in [0,1]. Missing -> 0."""
    vals = [v for v in values if v is not None]
    if value is None or not vals:
        return 0.0
    return sum(1 for v in vals if v <= value) / len(vals)


# --------------------------------------------------------------------------- #
# One-liners (deterministic, jargon-free)
# --------------------------------------------------------------------------- #
def _f_imp(v):
    return "—" if v is None else f"{int(round(v)):,}"
def _f_ctr(v):
    return "—" if v is None else f"{v:.1f}%"
def _f_cpa(v):
    return "—" if v is None else f"${v:,.0f}"
def _age_words(a):
    return {"18-24": "18 to 24", "25-34": "25 to 34", "35-44": "35 to 44",
            "45-54": "45 to 54", "55-64": "55 to 64", "65+": "65 and up"}.get(a, a)


def _build_read(ad: dict, peers: list, key: str) -> str:
    """One concise line: the ad's standout vs. its category peers, with the number."""
    p1 = ad["p1"]
    if len(peers) <= 1:
        return "Only ad in this group."
    imps = [p["p1"]["imp"] for p in peers]
    ctrs = [p["p1"]["ctr"] for p in peers]
    cpas = [p["p1"]["cpa"] for p in peers]
    ranks = {
        "reach": _rank_high(p1["imp"], imps),
        "clicks": _rank_high(p1["ctr"], ctrs),
        "cost": _rank_low(p1["cpa"], cpas),
    }
    best = min(ranks, key=ranks.get)
    worst = max(ranks, key=ranks.get)
    best_txt = {
        "reach": f"More people saw this than most ads here, about {_f_imp(p1['imp'])}",
        "clicks": f"People click this more than the others here, around {_f_ctr(p1['ctr'])}",
        "cost": f"This gets the cheapest results in the group, about {_f_cpa(p1['cpa'])} each",
    }[best]
    if best == worst:
        return best_txt + "."
    worst_txt = {
        "reach": "though fewer people saw it than its neighbors",
        "clicks": "though people click it a little less than the rest",
        "cost": "though each result costs a bit more than its peers",
    }[worst]
    return f"{best_txt}, {worst_txt}."


def _build_trend(ad: dict) -> str:
    """Plain-spoken period-over-period change."""
    p1, p2 = ad["p1"], ad["p2"]
    if p2["imp"] is None and p2["ctr"] is None and p2["cpa"] is None:
        return "It's brand new this window, so there's nothing earlier to compare it to."
    d = _deltas(p1, p2)
    bits = []
    cp = d["cpa_pct"]
    if cp is not None and abs(cp) >= 5:
        bits.append(f"results got {abs(round(cp))}% cheaper than the days before" if cp < 0
                    else f"results got {abs(round(cp))}% more expensive than before")
    pp = d["ctr_pp"]
    if pp is not None and abs(pp) >= 0.1 and len(bits) < 2:
        bits.append("a few more people are clicking" if pp > 0 else "fewer people are clicking")
    if not bits:
        return "It's holding about steady with the days before."
    s = " and ".join(bits)
    return s[0].upper() + s[1:] + "."


def _build_segment_insight(ad: dict, selected: Optional[set], age_available: bool) -> str:
    if not age_available:
        return ""
    seg = ad["segments"]
    with_ctr = [a for a in AGE_ORDER if a in seg and seg[a]["ctr"] is not None]
    if len(with_ctr) < 2:
        return ""
    ctrs = {a: seg[a]["ctr"] for a in with_ctr}
    cpas = {a: seg[a]["cpa"] for a in with_ctr if seg[a]["cpa"] is not None}
    parts = []
    if cpas:
        c = min(cpas, key=cpas.get)
        parts.append(f"results are cheapest with {_age_words(c)}")
    b = max(ctrs, key=ctrs.get)
    parts.append(f"{_age_words(b)} click it the most")
    out = ", and ".join(parts)
    out = out[0].upper() + out[1:] + "."
    if selected:
        sel = [ctrs[a] for a in selected if a in ctrs]
        if sel:
            mean_all = sum(ctrs.values()) / len(ctrs)
            sel_mean = sum(sel) / len(sel)
            if sel_mean > mean_all * 1.1:
                out += " The age group you're viewing clicks a bit more than its usual."
            elif sel_mean < mean_all * 0.9:
                out += " The age group you're viewing clicks a bit less than its usual."
    return out


# --------------------------------------------------------------------------- #
# Formatting helpers
# --------------------------------------------------------------------------- #
def _r(v: Optional[float], nd: int = 0):
    if v is None:
        return None
    return round(v, nd) if nd else round(v)


def _round_metrics(m: dict) -> dict:
    return {
        "imp": _r(m["imp"]),
        "ctr": _r(m["ctr"], 2),
        "cpa": _r(m["cpa"], 2),
    }
