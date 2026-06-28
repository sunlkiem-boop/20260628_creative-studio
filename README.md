# Uplane Creative Studio

An ad-creative **performance analyzer** and **prompt generator** in two tabs:

1. **Performance Review** *(built — Phase 1)* — upload a Meta Ads Manager CSV, and
   every ad is sorted into seven performance buckets across the two reporting periods,
   each row carrying a plain-English read of how it's doing. Views are saveable per client.
2. **Creative Studio** *(built)* — import a saved view, read each creative's metadata against
   the creative-schema, **codify the winning formula** (Winners vs Losers), and get an
   interactive, per-ad **prompt builder** for every category except Losers.

It reuses the proven shape of the **Uplane Compliance Copilot**: a local FastAPI helper on
`127.0.0.1` plus (later) a Chrome extension, with a dual Claude backend (your `claude` CLI
login by default, Anthropic API optionally).

---

## Run it

```bash
cd copilots/uplane-creative-studio/helper
./run.sh                       # first run builds an isolated Python 3.12 venv via uv
```

Then open **http://127.0.0.1:8788**. Leave the terminal open while you work.

Sanity check (another terminal): `curl -s http://127.0.0.1:8788/health`

A sample CSV to try it with:
`uplane/clients/vocara/performance data-vocara/ad-performance-data-vocara-20260625.csv`

---

## Layout

```
uplane-creative-studio/
├── helper/        FastAPI on 127.0.0.1:8788 — serves the web UI + JSON API
│   ├── app.py         endpoints + static mount
│   ├── analysis.py    Tab 1 core: parse, aggregate, filter, classify, one-liners
│   ├── clients.py     client folders + knowledge-base lookup (from compliance copilot)
│   ├── views.py       saved views + per-client "previous session" thresholds
│   ├── run.sh         uv venv + uvicorn
│   └── requirements.txt
├── webapp/        static SPA (index.html, app.js, styles.css) — no build step (dark UI)
├── engine/        creative-schema_20260625.csv  (the analyzer taxonomy, for Phase 2)
├── extension/     Chrome extension that pulls creatives from Meta Ads Manager
└── data/
    ├── views/<client>/<id>.json   saved views (no CSV inside)
    ├── creatives/<client>/        pulled ad thumbnails (matched by ad name)
    └── sessions/<client>.json     last-used filter thresholds
```

The **client** dropdown is the folder list under `uplane/clients/`
(aonic, sunday natural, vocara, wagetap). Override with `UPLANE_CLIENTS_DIR`.

---

## How Tab 1 works

**The CSV.** A Meta Ads Manager export is one row per *ad × age-segment*; every metric
column is suffixed with one of two reporting periods, e.g.
`Impressions (Jun 22, 2026 - Jun 24, 2026)`. The analyzer needs **two** periods — if it
finds only one it stops and tells you to re-export with Compare mode.

**Aggregation.** An ad is rolled up from its age-segment rows using the underlying counts
(impressions, clicks, spend, results) — never by averaging ratios — so
`CTR = Σclicks / Σimpressions` and `CPA = Σspend / Σresults` stay correct. Selecting an
age segment re-aggregates over just those rows.

**Filters (upload screen).** Delivery status (multi-select), and Impressions / CTR / CPA
thresholds that must hold in **both** periods (CPA is a ceiling; the others are floors).
`0` means "ignore this gate". Each threshold can be Off, the **Average** (computed from the
file), a **Custom** value, or the value from your **previous session**.

**The seven categories** come from splitting each metric high/low at a percentile cutoff
(default 50th; "high" = strictly above the cutoff, so a mass of zero-click ads correctly
reads as low CTR):

| | Impressions | CTR | Cost/result |
|---|---|---|---|
| **Winners** | high | high | low |
| **Heavyweight** | high | high | high |
| **Lightweight** | high | low | low |
| **Strong potential** | low | high | low |
| **Medium potential** | low | low | low |
| **Weak potential** | low | high | high |
| **Losers** | any | low | high |

Each category shows the top *N* (default 10) ranked by a good-direction composite (with
deterministic tiebreakers — impressions, then cost/result, then name — so equal-score ads
never reshuffle). Per ad you get both periods with the **period-over-period change** on
Period 2 (% for impressions & cost, percentage-points for CTR; green = better, red = worse),
and two plain-English lines *below* each ad: how it stands vs. its category peers, and a
cross-segment insight (sharper when you've selected a specific age group). One-liners are
computed from the data — no LLM — so Tab 1 is instant, offline and free.

High/low buckets are judged **relative to the current view**, so a weak segment still
surfaces its relative best. Each category heading shows its average CTR & cost/result (active
ads, ≥1 impression), and an account-wide **benchmark bar** shows the overall average; any ad
that is below average on click rate *and* above average on cost gets a red **below avg** flag
— so "best of a weak segment" never reads as genuinely good.

**Save view** freezes the analysis *without the CSV* (periods, settings, categories, rows,
numbers, one-liners) under `data/views/<client>/`. The sidebar groups saved views by client;
click one to reload it. These also feed Tab 2's import.

---

## Creative Studio (Tab 2) — winning formula → prompt builder

Pick a saved view → the engine reads each pulled creative into a curated slice of the
creative-schema (via Claude vision: default `claude` CLI, or an API key in `.env`), then:

1. **Winning formula** — codified by *contrasting Winners vs Losers* (the elements winners
   have that losers don't), shown as an **editable preset** table (each row: part, value,
   winners% vs losers%). Edit a value to override the Locked parts below. Saved per client at
   `data/formula/<client>.json` (the "what works" memory).
2. **Per-ad builder cards** for every category except Losers. Each ad's creative "parts" are:
   🔒 **Locked** (the formula / a prescribed fix), ◆ **Recommended** (formula value, switchable),
   or ○ **Freeform** (option buttons — the shallow color/text/tagline/graphics variations).
   Which parts lock follows a performance diagnosis: CTR-weak categories lock the **attention**
   parts, CPA-weak lock the **conversion** parts, winners/strong-potential lock everything but
   the Look knobs. Each card assembles a copy-ready prompt live (no em-dashes) with a **Copy** button.

Live vision needs your authenticated `claude` (or an `ANTHROPIC_API_KEY`); results are cached
per creative under `data/metadata/<client>/`. Helper endpoints: `POST /studio`, `POST /metadata`,
`GET /formula`, `GET /llm-backend`.

## Roadmap
- Live-DOM tuning of the Meta extension selectors (works on the first scan; refine as needed).
- **Full-res ad-preview pull** — sharper creatives → better metadata and larger Tab 1 images
  than the ~128px table thumbnails.
- Creative Studio: the **upload-your-own-image** path, a **memory download** button (schema
  table / plain text), and real video analysis (currently the poster frame only).

---

## Pulling creatives from Meta Ads Manager

Each ad in Tab 1 has a thumbnail slot. To fill it, the `extension/` folder is a Chrome
extension that scrapes creatives from Ads Manager and sends them to the helper, matched by
ad name. Flow:

1. In the app, open a view and click **Pull creatives** — it records the view's ad names for
   the client and shows the steps.
2. Load the extension once: `chrome://extensions` → Developer mode → **Load unpacked** →
   select `extension/`. Use the Chrome profile signed into the client's Meta account (a
   different Google account is fine — this is *your* extension, no Anthropic/Google login).
3. Open `adsmanager.facebook.com`, switch to the right account (check the "owned by" name in
   the account switcher), open the **Ads** tab. The panel (bottom-right) lets you pick the
   client and **Scan visible ads** (capture what's on screen) or **Auto-search from app**
   (type each requested name into the Ads search and capture the match).
4. Back in the app, click **Show thumbnails**.

The helper stores images under `data/creatives/<client>/` (Meta CDN URLs expire, so we keep
the bytes) and serves them at `/creative`.

**Caveat:** Meta's Ads Manager DOM is obfuscated and changes often, and it can't be tested
from here (it's behind a separate login). The scraper uses heuristics — *small fbcdn images =
ad thumbnails; longest plausible row text = ad name* — and logs what it finds. If a scan finds
0 ads or the wrong names, that's the part to tune against your live page.
