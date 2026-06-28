#!/usr/bin/env python
"""Find creatives that have NO metadata labels yet (cache misses) and either label
them directly (if ANTHROPIC_API_KEY is set) or prep them for a Claude Code session.

This is the "Option B" orchestration tool: the helper's own `claude` subprocess is
auth-blocked (host-managed Desktop auth), so new creatives can't self-label without
an API key. This script makes re-labeling TARGETED (only the un-labeled ones) and
one-command.

Usage:
    .venv/bin/python label_new.py [client]      # default client: vocara

Behaviour:
  * If ANTHROPIC_API_KEY is set  -> labels the new creatives right here (self-serve).
  * Otherwise                    -> writes batch files to /tmp/ucs_label/ + schema.txt
                                    and prints what to do (run /label-creatives, or
                                    ask Claude Code to "label the new <client> creatives").
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import creatives
import engine


def unlabeled(client: str) -> list[dict]:
    """Manifest creatives with a usable image/poster but no metadata cache file yet."""
    man = creatives.load_manifest(client)
    d = creatives._client_dir(client)
    todo = []
    for v in man.values():
        nm = v.get("ad_name")
        if not nm or engine._meta_path(client, nm).is_file():
            continue  # no name, or already labeled
        is_video = (v.get("media_type", "")).startswith("video")
        if is_video:  # label the poster frame for videos
            p = d / (Path(v["file"]).stem + ".poster.jpg")
            if not p.is_file():
                p = creatives.creative_file(client, nm)
        else:
            p = creatives.creative_file(client, nm)
        if p and Path(p).is_file():
            todo.append({
                "ad_name": nm,
                "path": str(Path(p).resolve()),
                "cache_path": str(engine._meta_path(client, nm).resolve()),
                "type": "video" if is_video else "image",
            })
    return todo


def main():
    client = sys.argv[1] if len(sys.argv) > 1 else "vocara"
    todo = unlabeled(client)
    if not todo:
        print(f"✓ All {client} creatives already have metadata. Nothing to label.")
        return

    import llm
    if llm.backend_info().get("backend") == "api":
        print(f"Labeling {len(todo)} new {client} creative(s) via API key…")
        names = [t["ad_name"] for t in todo]
        _labels, status = engine.analyze_many(client, names)
        ok = sum(1 for s in status if s.get("ok"))
        print(f"✓ Done: {ok}/{len(names)} labeled. Creative Studio will read them from cache.")
        return

    # No API key → prep batches for a Claude Code session (the agent-labeling path).
    outdir = Path("/tmp/ucs_label")
    outdir.mkdir(exist_ok=True)
    for f in outdir.glob("*"):
        f.unlink()
    B = 8
    batches = [todo[i:i + B] for i in range(0, len(todo), B)]
    for i, b in enumerate(batches):
        (outdir / f"batch_{i}.json").write_text(json.dumps(b, indent=2))
    (outdir / "schema.txt").write_text(engine._instructions("image"))
    print(f"{len(todo)} {client} creative(s) need labeling — no API key set, so they "
          f"can't self-label.")
    print(f"Prepped {len(batches)} batch file(s) + schema in {outdir}/")
    print(f"→ In a Claude Code session in this project, run:  /label-creatives {client}")
    print(f"  (or just say: \"label the new {client} creatives\")")


if __name__ == "__main__":
    main()
