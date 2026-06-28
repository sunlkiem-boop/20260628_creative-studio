"""
Client discovery + knowledge-base lookup.

Adapted from the Uplane Compliance Copilot's kb.py. Pure filesystem: lists the
per-client folders under uplane/clients (these are the options in the client
dropdown) and finds the newest `knowledge-base-*` document for a client (used by
Tab 2 to ground creative analysis). No network, no LLM here.
"""
from __future__ import annotations

import os
import re
from datetime import datetime, date
from pathlib import Path
from typing import Optional

# Where the per-client folders live. Override with UPLANE_CLIENTS_DIR.
CLIENTS_DIR = Path(
    os.environ.get("UPLANE_CLIENTS_DIR", "/Users/sunkim/Desktop/uplane/clients")
).expanduser()

KB_PREFIX = "knowledge-base-"
SUPPORTED_EXTS = {".pdf", ".md", ".markdown", ".txt", ".html", ".htm"}
_DATE_RE = re.compile(r"(\d{8})(?=\D*$)")  # last run of 8 digits in the name


def list_clients() -> list[str]:
    """Folder names under CLIENTS_DIR, alphabetical, hidden/system entries skipped."""
    if not CLIENTS_DIR.is_dir():
        return []
    out = []
    for entry in sorted(CLIENTS_DIR.iterdir(), key=lambda p: p.name.lower()):
        if entry.is_dir() and not entry.name.startswith("."):
            out.append(entry.name)
    return out


def _client_dir(client: str) -> Path:
    """Resolve a client folder, guarding against path traversal."""
    safe = Path(client).name  # strip any slashes
    d = (CLIENTS_DIR / safe).resolve()
    if CLIENTS_DIR.resolve() not in d.parents and d != CLIENTS_DIR.resolve():
        raise ValueError("invalid client")
    if not d.is_dir():
        raise FileNotFoundError(f"client folder not found: {client}")
    return d


def _parse_date(filename: str) -> Optional[date]:
    m = _DATE_RE.search(filename)
    if not m:
        return None
    try:
        return datetime.strptime(m.group(1), "%Y%m%d").date()
    except ValueError:
        return None


def list_knowledge_bases(client: str) -> list[dict]:
    """Every `knowledge-base-*` file in the client folder, newest first."""
    d = _client_dir(client)
    items = []
    for p in d.iterdir():
        if not p.is_file() or not p.name.lower().startswith(KB_PREFIX):
            continue
        parsed = _parse_date(p.stem)
        items.append(
            {
                "filename": p.name,
                "date": parsed.isoformat() if parsed else None,
                "_date_key": parsed or date.min,
                "_mtime": p.stat().st_mtime,
                "ext": p.suffix.lower(),
                "supported": p.suffix.lower() in SUPPORTED_EXTS,
            }
        )
    items.sort(key=lambda it: (it["_date_key"], it["_mtime"]), reverse=True)
    for i, it in enumerate(items):
        it["is_latest"] = i == 0
        del it["_date_key"]
        del it["_mtime"]
    return items


def latest_knowledge_base(client: str) -> Optional[dict]:
    kbs = list_knowledge_bases(client)
    return kbs[0] if kbs else None


# --------------------------------------------------------------------------- #
# Knowledge base as FOUNDATIONAL material for ad creation.
# Delegates extraction to the shared one-source-of-truth reader so the Studio,
# the Compliance Copilot, and the scraper all ground in the same thing.
# --------------------------------------------------------------------------- #
import sys as _sys

_UPLANE_DIR = os.environ.get("UPLANE_DIR", os.path.expanduser("~/Desktop/uplane"))
if _UPLANE_DIR not in _sys.path:
    _sys.path.insert(0, _UPLANE_DIR)

try:
    import client_kb as _client_kb  # shared reader (latest/text/foundation)
except Exception:  # pragma: no cover - degrade gracefully if module missing
    _client_kb = None


def kb_text(client: str) -> str:
    """Full text of the client's newest knowledge base (empty if none/unreadable)."""
    if _client_kb is None:
        return ""
    try:
        return _client_kb.text(client)
    except Exception:
        return ""


def brand_foundation(client: str, max_chars: int = 1600) -> str:
    """Concise, prompt-ready block of the client's NON-NEGOTIABLES (brand colors,
    approved copy, claims, FDA/legal must-dos). Prepended to generation prompts so
    every ad the Studio proposes already respects the knowledge base."""
    if _client_kb is None:
        return ""
    try:
        return _client_kb.foundation(client, max_chars=max_chars)
    except Exception:
        return ""
