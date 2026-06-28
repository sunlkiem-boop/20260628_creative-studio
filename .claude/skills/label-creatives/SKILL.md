---
name: label-creatives
description: Label new Uplane Creative-Studio creatives that have no metadata yet (cache misses), so Tab 2 can read them without the auth-blocked `claude` subprocess. Use when the user uploads a new batch of creatives and Creative Studio shows "couldn't read" / "0 analyzed", or when the user asks to "label the new <client> creatives".
---

# Label new creatives (Uplane Creative Studio)

The helper's `claude -p` vision call is **structurally auth-blocked** on this machine
(host-managed Claude Desktop auth — a spawned subprocess gets 401, unfixable without an
API key). So Creative Studio reads creative metadata from an on-disk cache
(`data/metadata/<client>/<hash>.json`) and only calls `claude` on a cache miss. This skill
fills the cache for any NEW (un-labeled) creatives by doing the vision yourself.

## Steps

1. **Detect what's missing** (targeted — only un-labeled creatives):
   ```
   cd /Users/sunkim/Desktop/copilots/uplane-creative-studio/helper
   .venv/bin/python label_new.py <client>     # default client: vocara
   ```
   - If it prints "All … already labeled" → nothing to do; stop.
   - If an `ANTHROPIC_API_KEY` is set it labels them itself → done, stop.
   - Otherwise it writes `/tmp/ucs_label/batch_*.json` + `/tmp/ucs_label/schema.txt`.

2. **Label each batch with parallel Sonnet subagents** (one Agent per `batch_*.json`, all in
   one message so they run concurrently; `model: "sonnet"`). Give each agent this task:
   > Read `/tmp/ucs_label/schema.txt` (the field spec) and your `/tmp/ucs_label/batch_N.json`
   > (a list of `{ad_name, path, cache_path, type}`). For EACH item: use Read on `path` to view
   > the image, assign the single best value for every field — enum values MUST come from THAT
   > field's own allowed list (never borrow from another field; e.g. `price_anchor` is only for
   > `offer_mechanic`, not `proof_type`), lowercase verbatim; fill the 5 text fields
   > (main_text_exact, cta_text_exact, core_claim, dominant_color_1_hex, dominant_color_2_hex).
   > Then Write `cache_path` as `{"ad_name":"<exact name>","labels":{<all 17 enum + 5 text>}}`.
   > Reply only with `wrote N/M`.

3. **Validate + coerce** any invalid enums against `engine.FIELD_OPTIONS` (fallback order:
   `unclear` → `none` → `other` → first option), fill any missing fields, and confirm the cache
   reads back cleanly:
   ```
   .venv/bin/python - <<'PY'
   import json; from pathlib import Path; import engine
   items=[]
   for p in sorted(Path("/tmp/ucs_label").glob("batch_*.json")): items+=json.loads(p.read_text())
   opts=engine.FIELD_OPTIONS; req=[f[0] for f in engine.FIELDS]; txt=[f[0] for f in engine.TEXT_FIELDS]
   def fb(f):
       for x in ("unclear","none","other"):
           if x in opts[f]: return x
       return opts[f][0]
   for it in items:
       p=Path(it["cache_path"]); 
       if not p.is_file(): continue
       r=json.loads(p.read_text()); L=r.get("labels",{}); ch=False
       for f in req:
           if L.get(f) not in opts[f]: L[f]=fb(f); ch=True
       for f in txt:
           if not isinstance(L.get(f),str): L[f]=""; ch=True
       if ch: r["labels"]=L; p.write_text(json.dumps(r,indent=2))
   names=[it["ad_name"] for it in items]
   _,st=engine.analyze_many("vocara", names)   # change client if needed
   print("ok", sum(1 for s in st if s["ok"]), "/", len(names), "from cache")
   PY
   ```

4. **Report** how many were labeled, then tell the user to reload Creative Studio and re-import
   the view — it now reads everything from cache (no `claude`, no 401).

Tip: this same `label_new.py` becomes fully self-serve the moment an `ANTHROPIC_API_KEY` is in
`helper/.env` — step 1 then labels everything itself and steps 2–3 are skipped.
