"""
Uplane Creative Studio — local helper API.

Runs on 127.0.0.1:8788 only. Serves the web UI (the two-tab app) AND the JSON
API behind it. Phase 1 covers Tab 1 (Performance Review):

  GET  /health                 -> status
  GET  /clients                -> ["aonic", "sunday natural", "vocara", "wagetap"]
  POST /inspect  (multipart)   -> quick look at a CSV: periods, ages, prefills
  POST /analyze  {upload_id..} -> 7 categories with both-period rows + one-liners
  GET  /views?client=          -> saved views (sidebar)
  POST /views                  -> save a view (no CSV stored)
  GET  /views/{id}             -> reload a saved view
  DEL  /views/{id}             -> delete a saved view
  GET  /session/{client}       -> last-used thresholds ("previous session")

The static web UI is mounted last, at "/", from ../webapp.
"""
from __future__ import annotations

import re
import uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent / ".env")  # optional ANTHROPIC_API_KEY / LLM_BACKEND

import analysis
import clients
import creatives
import engine
import explore
import formula
import llm
import profile as profile_mod
import views

HELPER_DIR = Path(__file__).resolve().parent
WEBAPP_DIR = HELPER_DIR.parent / "webapp"
PORT = 8788

app = FastAPI(title="Uplane Creative Studio")
app.add_middleware(
    CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"]
)

# upload_id -> parsed analysis.Dataset (in-memory; single-user local helper)
_UPLOADS: dict[str, analysis.Dataset] = {}


# --------------------------------------------------------------------------- #
# Models
# --------------------------------------------------------------------------- #
class AnalyzeReq(BaseModel):
    upload_id: str
    client: str = ""
    filters: dict = {}
    display: dict = {}
    age_selection: list[str] = []
    media_filter: str = "all"   # all | image | video


class SaveViewReq(BaseModel):
    client: str
    label: str = ""
    ad_type: str = "image"
    settings: dict = {}
    result: dict


class SaveCreativesReq(BaseModel):
    client: str
    ads: list[dict] = []   # [{name, image_base64 (data URL)}]


class PullReq(BaseModel):
    client: str
    ad_names: list[str] = []


class DiagnosticsReq(BaseModel):
    client: str = ""
    report: dict = {}


class MetadataReq(BaseModel):
    client: str
    ad_type: str = "image"
    ad_names: list[str] = []
    force: bool = False


class StudioReq(BaseModel):
    client: str
    ad_type: str = "image"
    categories: dict = {}   # {category_key: [ad_name, ...]} from a Tab-1 view


class ExploreReq(BaseModel):
    client: str
    categories: dict = {}   # {category_key: [ad_name, ...]} from the imported view
    query: str = ""


# --------------------------------------------------------------------------- #
# Status / clients
# --------------------------------------------------------------------------- #
@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "uplane-creative-studio",
        "clients_dir": str(clients.CLIENTS_DIR),
        "clients_count": len(clients.list_clients()),
        "webapp_dir_exists": WEBAPP_DIR.is_dir(),
        "uploads_in_memory": len(_UPLOADS),
    }


@app.get("/clients")
def get_clients():
    return {"clients": clients.list_clients()}


@app.get("/knowledge-base")
def knowledge_base(client: str):
    """The client's knowledge base as foundational material for ad creation.
    Returns the concise non-negotiables (`foundation`) that the builder prepends
    to every generation prompt, plus which doc it came from."""
    client = (client or "").strip()
    if not client:
        return {"client": "", "filename": None, "foundation": "", "has_kb": False}
    try:
        kb = clients.latest_knowledge_base(client)
    except Exception:
        kb = None
    foundation = clients.brand_foundation(client)
    return {
        "client": client,
        "filename": (kb or {}).get("filename"),
        "date": (kb or {}).get("date"),
        "foundation": foundation,
        "has_kb": bool(foundation),
    }


# --------------------------------------------------------------------------- #
# Inspect / analyze
# --------------------------------------------------------------------------- #
@app.post("/inspect")
async def inspect(file: UploadFile = File(...)):
    raw = await file.read()
    try:
        ds = analysis.parse_csv(raw)
    except analysis.TwoPeriodError as e:
        return JSONResponse({"ok": False, "error": str(e), "reason": "two_periods"})
    except ValueError as e:
        return JSONResponse({"ok": False, "error": str(e), "reason": "parse"})
    upload_id = uuid.uuid4().hex
    _UPLOADS[upload_id] = ds
    info = analysis.inspect(ds)
    info["upload_id"] = upload_id
    info["filename"] = file.filename
    return info


@app.post("/analyze")
def analyze(req: AnalyzeReq):
    ds = _UPLOADS.get(req.upload_id)
    if ds is None:
        raise HTTPException(
            status_code=410,
            detail="That upload is no longer in memory (the helper restarted). Please re-upload the CSV.",
        )
    media_types = creatives.media_types_for(req.client) if req.client else {}
    result = analysis.analyze(ds, req.filters, req.display, req.age_selection, media_types, req.media_filter)
    creatives.attach_to_result(result, req.client)  # per-ad thumbnails, if pulled
    # Remember thresholds for the "previous session" radio next time.
    if req.client:
        views.set_session(
            req.client,
            {
                "impressions_min": req.filters.get("impressions_min", 0),
                "ctr_min": req.filters.get("ctr_min", 0),
                "cpa_max": req.filters.get("cpa_max", 0),
                "delivery": req.filters.get("delivery", []),
                "per_category": req.display.get("per_category", 10),
                "percentile": req.display.get("percentile", 50),
            },
        )
        # Living profile: every analysis updates this client's profile in place.
        try:
            profile_mod.save_profile(
                req.client, req.media_filter or "image",
                {"filters": req.filters, "display": req.display,
                 "age_selection": req.age_selection, "media_filter": req.media_filter},
                result,
            )
        except Exception:
            pass  # never let profile persistence break an analysis
    return result


# --------------------------------------------------------------------------- #
# Views (sidebar) + sessions
# --------------------------------------------------------------------------- #
@app.get("/views")
def get_views(client: str = ""):
    return {"views": views.list_views(client or None)}


@app.post("/views")
def post_view(req: SaveViewReq):
    summary = views.save_view(req.client, req.label, req.ad_type, req.settings, req.result)
    return {"ok": True, "view": summary}


@app.get("/views/{vid}")
def get_one_view(vid: str, client: str = ""):
    rec = views.get_view(vid, client or None)
    if rec is None:
        raise HTTPException(status_code=404, detail="view not found")
    creatives.attach_to_result(rec.get("result", {}), rec.get("client", ""))
    return rec


@app.get("/profile")
def get_profile(client: str):
    """The client's living performance profile (latest analysis, distilled)."""
    return profile_mod.build_profile(client)


@app.get("/profiles")
def get_profiles():
    """Sidebar list: one living profile per client (replaces the saved-views list)."""
    return {"profiles": profile_mod.list_profiles()}


@app.get("/profile-analysis")
def get_profile_analysis(client: str):
    """The full latest analysis behind a client's profile (for the results screen)."""
    r = profile_mod.full_result(client)
    if r is None:
        raise HTTPException(status_code=404, detail="no profile for this client yet")
    creatives.attach_to_result(r, client)
    return {"client": client, "result": r}


# --------------------------------------------------------------------------- #
# Creatives (pulled from Meta Ads Manager by the Chrome extension)
# --------------------------------------------------------------------------- #
@app.post("/creatives")
def post_creatives(req: SaveCreativesReq):
    return creatives.save_creatives(req.client, req.ads)


@app.get("/creative")
def get_creative(client: str, name: str, download: int = 0, poster: int = 0):
    if poster:
        pp = creatives.poster_file(client, name)
        if pp is None:
            raise HTTPException(status_code=404, detail="no poster for that ad")
        return FileResponse(str(pp))
    p = creatives.creative_file(client, name)
    if p is None:
        raise HTTPException(status_code=404, detail="no creative for that ad")
    if download:
        safe = re.sub(r"[^\w .\-]+", "_", name).strip() or "creative"
        return FileResponse(str(p), filename=f"{safe}{p.suffix}")
    return FileResponse(str(p))


@app.get("/creatives-status")
def creatives_status(client: str):
    return creatives.status(client)


@app.get("/library")
def get_library(client: str):
    return creatives.library(client)


@app.post("/pull-request")
def post_pull_request(req: PullReq):
    return {"ok": True, "pull": creatives.set_pull_request(req.client, req.ad_names)}


@app.get("/pull-request")
def get_pull_request(client: str = ""):
    return creatives.get_pull_request(client or None)


# --------------------------------------------------------------------------- #
# Creative Studio (Tab 2): metadata read -> winning formula -> per-ad cards
# --------------------------------------------------------------------------- #
@app.get("/llm-backend")
def llm_backend():
    return llm.backend_info()


@app.get("/metadata-progress")
def metadata_progress(client: str):
    """Live progress of the per-creative read (for the Creative Studio loading bar)."""
    return engine.get_progress(client)


@app.post("/metadata")
def post_metadata(req: MetadataReq):
    labels, status = engine.analyze_many(req.client, req.ad_names, req.ad_type, req.force)
    return {"ok": True, "backend": llm.backend_info(), "labels": labels, "status": status}


@app.get("/formula")
def get_formula(client: str):
    return {"formula": formula.load(client)}


@app.post("/studio")
def studio(req: StudioReq):
    cats = req.categories or {}
    winners = cats.get("winners", [])
    losers = cats.get("losers", [])
    # cards for every non-loser category; analyze winners+losers (contrast) + those ads.
    card_cats = {k: v for k, v in cats.items() if k in formula.CATEGORY_DIAGNOSIS}
    need = set(winners) | set(losers)
    for v in card_cats.values():
        need |= set(v)
    labels, status = engine.analyze_many(req.client, sorted(need), req.ad_type)
    _mtypes = creatives.media_types_for(req.client)

    win_labels = [labels[a] for a in winners if a in labels]
    los_labels = [labels[a] for a in losers if a in labels]
    f = formula.codify(win_labels, los_labels)
    formula.save(req.client, req.ad_type, f, {"winners": len(win_labels), "losers": len(los_labels)})

    cards = {}
    for k, ads in card_cats.items():
        built = []
        for a in ads:
            if a not in labels:
                continue
            card = formula.build_card(k, labels[a], f)
            if card is None:
                continue
            card["ad_name"] = a
            card["creative_url"] = creatives.creative_url(req.client, a)
            card["creative_type"] = _mtypes.get(a, "image")
            card["creative_poster"] = creatives.poster_url(req.client, a)
            if card["creative_type"] == "video":
                card["video"] = engine.get_video_meta(req.client, a)
            lab = labels[a]
            card["description"] = {
                "headline": lab.get("headline", ""),
                "sub_headline": lab.get("sub_headline", ""),
                "subtext": lab.get("subtext", ""),
                "cta": lab.get("cta_text_exact", ""),
                "visual": lab.get("visual_description", ""),
            }
            built.append(card)
        cards[k] = built

    return {
        "ok": True,
        "backend": llm.backend_info(),
        "formula": f,
        "preset": formula.preset(f),
        "cards": cards,
        "traits": explore.trait_oneliners(req.client, cats, creatives.media_types_for(req.client)),
        "status": status,
        "counts": {"winners": len(win_labels), "losers": len(los_labels), "analyzed": len(labels)},
    }


@app.post("/explore")
def post_explore(req: ExploreReq):
    """Data-grounded what-if: join creative metadata to performance and count.
    No LLM/key — pure local stats over the cached labels."""
    return explore.explore(req.client, req.categories or {}, req.query or "")


@app.post("/diagnostics")
def post_diagnostics(req: DiagnosticsReq):
    """Receives a DOM diagnostic dump from the extension so the Ads Manager
    selectors can be tuned without seeing the live page."""
    import json as _json
    from datetime import datetime as _dt
    d = views.DATA_DIR / "diagnostics"
    d.mkdir(parents=True, exist_ok=True)
    ts = _dt.now().strftime("%Y%m%d-%H%M%S")
    payload = _json.dumps({"client": req.client, "saved_at": ts, "report": req.report}, indent=2)
    (d / f"diag-{ts}.json").write_text(payload, encoding="utf-8")
    (d / "latest.json").write_text(payload, encoding="utf-8")
    return {"ok": True, "saved_at": ts}


@app.delete("/views/{vid}")
def del_view(vid: str, client: str = ""):
    return {"ok": views.delete_view(vid, client or None)}


@app.get("/session/{client}")
def get_session(client: str):
    return {"session": views.get_session(client)}


# --------------------------------------------------------------------------- #
# Static web UI (mounted last so API routes win)
# --------------------------------------------------------------------------- #
if WEBAPP_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(WEBAPP_DIR), html=True), name="webapp")


if __name__ == "__main__":
    import uvicorn

    print(f"Uplane Creative Studio → http://127.0.0.1:{PORT}  (leave this window open)")
    uvicorn.run(app, host="127.0.0.1", port=PORT)
